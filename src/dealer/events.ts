import { evaluate } from '../cards.js';
import type { TableView } from '../server/protocol.js';

/** Facts the dealer may comment on. Derived only from public views, so the hole card cannot leak. */
export type DealerEvent =
  | { type: 'matchStart'; players: string[] }
  | { type: 'roundStart'; round: number; upCard: string }
  | { type: 'move'; player: string; move: 'hit' | 'stand' | 'double' | 'split'; total: number }
  | { type: 'bust'; player: string }
  | { type: 'blackjack'; player: string }
  | { type: 'roundEnd'; dealerTotal: number; dealerBust: boolean; results: { player: string; outcome: string; net: number }[] }
  | { type: 'matchEnd'; winners: string[]; reason: 'complete' | 'forfeit' | 'aborted' };

const name = (v: TableView, id: string) => v.players.find((p) => p.id === id)?.name ?? id;

/** Diff two consecutive spectator views into events. Pure. */
export function describeTransition(prev: TableView | null, next: TableView): DealerEvent[] {
  const out: DealerEvent[] = [];
  const idle = (p: TableView['phase']) => p === 'waiting' || p === 'preparing';
  if (idle(next.phase)) return out;
  if (!prev || idle(prev.phase)) out.push({ type: 'matchStart', players: next.players.map((p) => p.name) });

  const pr = prev?.round ?? null;
  const nr = next.round;
  if (!nr) return out;

  const isNewRound = !pr || (pr.phase === 'settled' && (nr.phase === 'playerTurns' || next.roundsPlayed > prev!.roundsPlayed));
  if (isNewRound) {
    const up = nr.dealer[0];
    if (up) out.push({ type: 'roundStart', round: next.roundsPlayed + (nr.phase === 'settled' ? 0 : 1), upCard: `${up.rank}${up.suit}` });
    for (const p of nr.players) {
      if (p.hands[0]?.status === 'blackjack') out.push({ type: 'blackjack', player: name(next, p.id) });
    }
  } else if (pr) {
    for (const p of nr.players) {
      const before = pr.players.find((x) => x.id === p.id)!;
      const who = name(next, p.id);
      const total = (i: number) => evaluate(p.hands[i]!.cards).total;
      if (p.hands.length > before.hands.length) {
        out.push({ type: 'move', player: who, move: 'split', total: total(0) });
        continue;
      }
      p.hands.forEach((h, i) => {
        const b = before.hands[i]!;
        if (h.cards.length > b.cards.length) {
          out.push({ type: 'move', player: who, move: h.doubled ? 'double' : 'hit', total: total(i) });
          if (h.status === 'bust') out.push({ type: 'bust', player: who });
        } else if (h.status === 'stood' && b.status === 'active') {
          out.push({ type: 'move', player: who, move: 'stand', total: total(i) });
        }
      });
    }
  }

  if (nr.phase === 'settled' && nr.result && (isNewRound || pr?.phase !== 'settled')) {
    out.push({
      type: 'roundEnd',
      dealerTotal: nr.result.dealerTotal,
      dealerBust: nr.result.dealerBust,
      results: nr.result.players.map((p) => ({
        player: name(next, p.id),
        outcome: p.hands.map((h) => h.outcome).join('+'),
        net: p.net,
      })),
    });
  }
  if (next.outcome && !prev?.outcome) {
    out.push({ type: 'matchEnd', winners: next.outcome.winners.map((id) => name(next, id)), reason: next.outcome.reason });
  }
  return out;
}
