import { RANKS, SUITS, evaluate, rankValue, type Card } from '../cards.js';
import type { HandView, TableView } from '../server/protocol.js';
import type { RoundResult } from '../round.js';
import { STAGE, STATUS, type GameState } from './duel.js';

export const cardOf = (id: number): Card => ({ suit: SUITS[Math.floor(id / 13)]!, rank: RANKS[id % 13]! });
const HAND_STATUS = ['active', 'stood', 'bust', 'blackjack'] as const;

/**
 * An on-chain game as the same spectator-safe `TableView` the chip table uses, so the AI dealer, the intent
 * parser and the UI work unchanged. `you` is a seat ('p0' / 'p1') or '' for a spectator. Pure.
 */
export function viewFromGame(g: GameState, opts: { you?: string; names?: string[]; now?: number } = {}): TableView {
  const ids = ['p0', 'p1'];
  const names = opts.names ?? ids.map((_, i) => `${g.players[i]!.toBase58().slice(0, 4)}…`);
  const phase: TableView['phase'] = ({
    [STATUS.waiting]: 'waiting', [STATUS.betting]: 'betting', [STATUS.awaitDeck]: 'preparing', [STATUS.inRound]: 'playing',
    [STATUS.finished]: 'finished', [STATUS.settled]: 'finished',
  } as Record<number, TableView['phase']>)[g.status] ?? 'waiting';

  const showRound = g.status === STATUS.inRound || g.roundsPlayed > 0;
  const settled = g.round.stage === STAGE.settled;
  const hands = (i: number): HandView[] => g.round.players[i]!.hands.map((h) => ({
    cards: h.cards.map(cardOf), bet: Number(h.bet), doubled: h.doubled, status: HAND_STATUS[h.status] ?? 'active',
  }));

  let result: RoundResult | null = null;
  if (showRound && settled) {
    const dealer = g.round.dealerCards.map(cardOf);
    const dv = evaluate(dealer);
    result = {
      dealerTotal: dv.total, dealerBlackjack: g.round.dealerBlackjack, dealerBust: dv.total > 21,
      players: g.round.players.map((p, i) => {
        const totalBet = p.hands.reduce((s, h) => s + Number(h.bet), 0);
        const returned = p.hands.reduce((s, h) => s + Number(h.payout), 0);
        return {
          id: ids[i]!, totalBet, returned, net: returned - totalBet, finalChips: Number(p.chips),
          hands: p.hands.map((h) => ({ outcome: h.outcome, bet: Number(h.bet), payout: Number(h.payout) })),
        } as never;
      }),
    };
  }

  const me = ids.indexOf(opts.you ?? '');
  const turn = g.status === STATUS.inRound && g.round.stage === STAGE.awaitAction ? g.round.turnPlayer : -1;
  let legalActions: TableView['legalActions'] = [];
  const active = turn >= 0 && turn === me ? g.round.players[me]!.hands.find((x) => x.status === 0) : undefined;
  if (active) {
    const p = g.round.players[me]!, h = active;
    legalActions = ['hit', 'stand'];
    if (h.cards.length === 2 && p.chips >= h.bet) {
      legalActions.push('double');
      if (rankValue(cardOf(h.cards[0]!).rank) === rankValue(cardOf(h.cards[1]!).rank) && p.hands.length < 4) legalActions.push('split');
    }
  }

  const finished = g.status === STATUS.finished || g.status === STATUS.settled;
  const [b0, b1] = [Number(g.bankrolls[0]), Number(g.bankrolls[1])];
  return {
    code: g.gameId.toString(), you: opts.you ?? '', phase,
    players: ids.map((id, i) => ({ id, name: names[i]!, connected: true, bankroll: Number(g.bankrolls[i]), hasBet: !!g.betPlaced[i] })),
    roundsPlayed: g.roundsPlayed, maxRounds: g.maxRounds, minBet: Number(g.minBet), maxBet: Number(g.maxBet),
    round: showRound ? {
      phase: settled ? 'settled' : 'playerTurns',
      // the chain only holds the hole card once it has been revealed, so this is already spectator-safe
      dealer: [...g.round.dealerCards.map(cardOf), ...(g.round.dealerCards.length < 2 && !settled ? [null] : [])],
      players: ids.map((id, i) => ({ id, hands: hands(i) })),
      turn: turn >= 0 ? { playerId: ids[turn]!, handIndex: g.round.players[turn]!.hands.findIndex((x) => x.status === 0) } : null,
      result,
    } : null,
    legalActions, deadline: g.turnDeadline > 0n ? Number(g.turnDeadline) * 1000 : null, dealerLine: null,
    outcome: finished ? { winners: b0 === b1 ? [] : [b0 > b1 ? 'p0' : 'p1'], bankrolls: { p0: b0, p1: b1 }, reason: 'complete' } : null,
    fairness: null,
  };
}
