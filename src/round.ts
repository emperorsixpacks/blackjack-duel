import { type Card, evaluate, rankValue } from './cards.js';
import { DEFAULT_RULES, type Rules } from './rules.js';

/**
 * A single round of blackjack as a pure state machine.
 *
 * Determinism contract: `startRound` + `applyAction` depend only on their arguments.
 * Cards are drawn from the FRONT of the supplied deck (index 0 first).
 *
 * Deal order: each player's first card in seat order, dealer up-card, each player's
 * second card, dealer hole card.
 *
 * Not supported (yet): insurance, surrender. The dealer peeks for blackjack when
 * showing an ace or ten-value card, so players never add chips against a dealer natural.
 */

export type HandStatus = 'active' | 'stood' | 'bust' | 'blackjack';
export type ActionType = 'hit' | 'stand' | 'double' | 'split';
export type Outcome = 'blackjack' | 'win' | 'push' | 'lose';

export interface PlayerHand {
  cards: Card[];
  bet: number;
  doubled: boolean;
  fromSplit: boolean;
  status: HandStatus;
}

export interface RoundPlayer {
  id: string;
  /** Chips NOT currently wagered; used to fund double / split. */
  chips: number;
  hands: PlayerHand[];
}

export interface Action {
  type: ActionType;
  playerId: string;
}

export type RoundEvent =
  | { type: 'deal'; to: string; card: Card; hole?: boolean }
  | { type: 'action'; playerId: string; handIndex: number; action: ActionType }
  | { type: 'dealerReveal'; card: Card }
  | { type: 'dealerDraw'; card: Card }
  | { type: 'peek'; dealerBlackjack: boolean }
  | { type: 'settled' };

export interface HandResult {
  outcome: Outcome | 'bust';
  bet: number;
  /** Chips returned to the player for this hand (stake included). 0 on a loss. */
  payout: number;
}

export interface PlayerResult {
  id: string;
  hands: HandResult[];
  totalBet: number;
  returned: number;
  net: number;
  /** chips + returned: the player's bankroll after the round. */
  finalChips: number;
}

export interface RoundResult {
  dealerTotal: number;
  dealerBlackjack: boolean;
  dealerBust: boolean;
  players: PlayerResult[];
}

export interface RoundState {
  rules: Rules;
  phase: 'playerTurns' | 'settled';
  players: RoundPlayer[];
  dealer: { cards: Card[]; holeRevealed: boolean };
  /** Undealt cards, next card first. */
  shoe: Card[];
  turn: { player: number; hand: number } | null;
  log: RoundEvent[];
  result: RoundResult | null;
}

export interface RoundConfig {
  players: { id: string; bet: number; chips: number }[];
  deck: readonly Card[];
  rules?: Partial<Rules>;
}

export class IllegalActionError extends Error {}
export class DeckExhaustedError extends Error {}

const isPosInt = (n: number) => Number.isInteger(n) && n > 0;

export function startRound(config: RoundConfig): RoundState {
  if (config.players.length === 0) throw new Error('A round needs at least one player');
  const ids = new Set<string>();
  for (const p of config.players) {
    if (ids.has(p.id)) throw new Error(`Duplicate player id: ${p.id}`);
    ids.add(p.id);
    if (!isPosInt(p.bet)) throw new Error(`Bet must be a positive integer (player ${p.id})`);
    if (!Number.isInteger(p.chips) || p.chips < 0) throw new Error(`Invalid chips (player ${p.id})`);
  }

  const s: RoundState = {
    rules: { ...DEFAULT_RULES, ...config.rules },
    phase: 'playerTurns',
    players: config.players.map((p) => ({
      id: p.id,
      chips: p.chips,
      hands: [{ cards: [], bet: p.bet, doubled: false, fromSplit: false, status: 'active' }],
    })),
    dealer: { cards: [], holeRevealed: false },
    shoe: [...config.deck],
    turn: null,
    log: [],
    result: null,
  };

  for (const p of s.players) dealTo(s, p.hands[0]!.cards, p.id);
  dealTo(s, s.dealer.cards, 'dealer');
  for (const p of s.players) dealTo(s, p.hands[0]!.cards, p.id);
  dealTo(s, s.dealer.cards, 'dealer', true);

  for (const p of s.players) {
    if (evaluate(p.hands[0]!.cards).naturalTwentyOne) p.hands[0]!.status = 'blackjack';
  }

  const up = s.dealer.cards[0]!;
  if (rankValue(up.rank) >= 10) {
    const dealerBlackjack = evaluate(s.dealer.cards).naturalTwentyOne;
    s.log.push({ type: 'peek', dealerBlackjack });
    if (dealerBlackjack) {
      for (const p of s.players) {
        for (const h of p.hands) if (h.status === 'active') h.status = 'stood';
      }
      return finish(s);
    }
  }

  return advance(s, { player: 0, hand: 0 });
}

export function legalActions(state: RoundState, playerId: string): ActionType[] {
  if (state.phase !== 'playerTurns' || !state.turn) return [];
  const player = state.players[state.turn.player]!;
  if (player.id !== playerId) return [];
  const hand = player.hands[state.turn.hand]!;
  if (hand.status !== 'active') return [];

  const actions: ActionType[] = ['hit', 'stand'];
  const two = hand.cards.length === 2;
  const canAfford = player.chips >= hand.bet;
  if (two && canAfford && (!hand.fromSplit || state.rules.doubleAfterSplit)) actions.push('double');
  if (
    two &&
    canAfford &&
    rankValue(hand.cards[0]!.rank) === rankValue(hand.cards[1]!.rank) &&
    player.hands.length < state.rules.maxHands
  ) {
    actions.push('split');
  }
  return actions;
}

/** Returns a NEW state; the input is never mutated. Throws IllegalActionError if not allowed. */
export function applyAction(state: RoundState, action: Action): RoundState {
  if (!legalActions(state, action.playerId).includes(action.type)) {
    throw new IllegalActionError(`Illegal action "${action.type}" by "${action.playerId}"`);
  }
  const s = cloneRound(state);
  const { player: pi, hand: hi } = s.turn!;
  const player = s.players[pi]!;
  const hand = player.hands[hi]!;
  s.log.push({ type: 'action', playerId: player.id, handIndex: hi, action: action.type });

  switch (action.type) {
    case 'hit':
      dealTo(s, hand.cards, player.id);
      settleHand(hand);
      break;
    case 'stand':
      hand.status = 'stood';
      break;
    case 'double':
      player.chips -= hand.bet;
      hand.bet *= 2;
      hand.doubled = true;
      dealTo(s, hand.cards, player.id);
      hand.status = evaluate(hand.cards).bust ? 'bust' : 'stood';
      break;
    case 'split': {
      player.chips -= hand.bet;
      const [first, second] = hand.cards as [Card, Card];
      const aces = first.rank === 'A';
      const make = (c: Card): PlayerHand => ({
        cards: [c],
        bet: hand.bet,
        doubled: false,
        fromSplit: true,
        status: 'active',
      });
      const a = make(first);
      const b = make(second);
      player.hands.splice(hi, 1, a, b);
      for (const h of [a, b]) {
        dealTo(s, h.cards, player.id);
        if (aces) h.status = 'stood';
        else settleHand(h);
      }
      break;
    }
  }
  return advance(s, { player: pi, hand: hi });
}

// ---- internals (operate on an already-cloned state) ----

/** Cards, events and results are never mutated in place, so only the containers are copied. */
function cloneRound(s: RoundState): RoundState {
  return {
    ...s,
    players: s.players.map((p) => ({ ...p, hands: p.hands.map((h) => ({ ...h, cards: [...h.cards] })) })),
    dealer: { ...s.dealer, cards: [...s.dealer.cards] },
    shoe: [...s.shoe],
    turn: s.turn && { ...s.turn },
    log: [...s.log],
  };
}

function dealTo(s: RoundState, target: Card[], to: string, hole = false): void {
  const card = s.shoe.shift();
  if (!card) throw new DeckExhaustedError('Deck exhausted');
  target.push(card);
  s.log.push(hole ? { type: 'deal', to, card, hole } : { type: 'deal', to, card });
}

/** After a card is added: bust on >21, auto-stand on 21. */
function settleHand(hand: PlayerHand): void {
  const v = evaluate(hand.cards);
  if (v.bust) hand.status = 'bust';
  else if (v.total === 21) hand.status = 'stood';
}

/** Move to the first active hand at or after `from`; if none remain, dealer plays and the round settles. */
function advance(s: RoundState, from: { player: number; hand: number }): RoundState {
  for (let p = from.player; p < s.players.length; p++) {
    const hands = s.players[p]!.hands;
    for (let h = p === from.player ? from.hand : 0; h < hands.length; h++) {
      if (hands[h]!.status === 'active') {
        s.turn = { player: p, hand: h };
        return s;
      }
    }
  }
  s.turn = null;
  return finish(s);
}

function finish(s: RoundState): RoundState {
  s.turn = null;
  s.dealer.holeRevealed = true;
  s.log.push({ type: 'dealerReveal', card: s.dealer.cards[1]! });

  // The dealer only draws if some hand could still be beaten.
  const contested = s.players.some((p) => p.hands.some((h) => h.status === 'stood'));
  if (contested) {
    while (dealerMustHit(s)) {
      const card = s.shoe.shift();
      if (!card) throw new DeckExhaustedError('Deck exhausted');
      s.dealer.cards.push(card);
      s.log.push({ type: 'dealerDraw', card });
    }
  }

  const dealer = evaluate(s.dealer.cards);
  const dealerBlackjack = dealer.naturalTwentyOne;
  const { num, den } = s.rules.blackjackPayout;

  const players: PlayerResult[] = s.players.map((p) => {
    const hands: HandResult[] = p.hands.map((h) => {
      const v = evaluate(h.cards);
      if (h.status === 'bust') return { outcome: 'bust', bet: h.bet, payout: 0 };
      if (h.status === 'blackjack') {
        return dealerBlackjack
          ? { outcome: 'push', bet: h.bet, payout: h.bet }
          : { outcome: 'blackjack', bet: h.bet, payout: h.bet + Math.floor((h.bet * num) / den) };
      }
      if (dealerBlackjack || (!dealer.bust && v.total < dealer.total)) {
        return { outcome: 'lose', bet: h.bet, payout: 0 };
      }
      if (dealer.bust || v.total > dealer.total) return { outcome: 'win', bet: h.bet, payout: h.bet * 2 };
      return { outcome: 'push', bet: h.bet, payout: h.bet };
    });
    const totalBet = hands.reduce((n, h) => n + h.bet, 0);
    const returned = hands.reduce((n, h) => n + h.payout, 0);
    return { id: p.id, hands, totalBet, returned, net: returned - totalBet, finalChips: p.chips + returned };
  });

  s.result = { dealerTotal: dealer.total, dealerBlackjack, dealerBust: dealer.bust, players };
  s.phase = 'settled';
  s.log.push({ type: 'settled' });
  return s;
}

function dealerMustHit(s: RoundState): boolean {
  const v = evaluate(s.dealer.cards);
  return v.total < 17 || (v.total === 17 && v.soft && s.rules.dealerHitsSoft17);
}
