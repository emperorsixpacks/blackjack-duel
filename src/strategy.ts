import { evaluate, rankValue } from './cards.js';
import { type ActionType, legalActions, type RoundState } from './round.js';

/**
 * Basic strategy (multi-deck, double after split) for the player whose turn it is.
 * Used to drive simulated players. Falls back gracefully when double/split is illegal.
 */
export function basicStrategy(state: RoundState): ActionType {
  const turn = state.turn!;
  const player = state.players[turn.player]!;
  const hand = player.hands[turn.hand]!;
  const legal = legalActions(state, player.id);
  const can = (a: ActionType) => legal.includes(a);
  const up = rankValue(state.dealer.cards[0]!.rank); // 2..11 (ace = 11)
  const v = evaluate(hand.cards);
  const between = (lo: number, hi: number) => up >= lo && up <= hi;

  if (can('split')) {
    const pair = rankValue(hand.cards[0]!.rank);
    const split =
      pair === 11 || pair === 8 ||
      (pair === 9 && (between(2, 6) || up === 8 || up === 9)) ||
      (pair === 7 && between(2, 7)) ||
      (pair === 6 && between(2, 6)) ||
      ((pair === 2 || pair === 3) && between(2, 7)) ||
      (pair === 4 && between(5, 6));
    if (split) return 'split';
  }

  const doubleOr = (fallback: ActionType): ActionType => (can('double') ? 'double' : fallback);

  if (v.soft) {
    const t = v.total;
    if (t >= 19) return 'stand';
    if (t === 18) {
      if (between(3, 6)) return doubleOr('stand');
      return up <= 8 ? 'stand' : 'hit';
    }
    if (t === 17) return between(3, 6) ? doubleOr('hit') : 'hit';
    if (t === 15 || t === 16) return between(4, 6) ? doubleOr('hit') : 'hit';
    return between(5, 6) ? doubleOr('hit') : 'hit'; // soft 13–14
  }

  const t = v.total;
  if (t >= 17) return 'stand';
  if (t >= 13) return between(2, 6) ? 'stand' : 'hit';
  if (t === 12) return between(4, 6) ? 'stand' : 'hit';
  if (t === 11) return doubleOr('hit');
  if (t === 10) return between(2, 9) ? doubleOr('hit') : 'hit';
  if (t === 9) return between(3, 6) ? doubleOr('hit') : 'hit';
  return 'hit';
}
