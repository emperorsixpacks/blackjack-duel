import { type Card, parseCards } from '../src/cards.js';
import { type Action, applyAction, type RoundState, startRound } from '../src/round.js';

/** Exact stacked deck: first card listed is dealt first. */
export const stack = (text: string): Card[] => parseCards(text);

export function round(deck: string, opts: { bet?: number; chips?: number; rules?: object } = {}) {
  return startRound({
    players: [{ id: 'p', bet: opts.bet ?? 10, chips: opts.chips ?? 0 }],
    deck: stack(deck),
    rules: opts.rules,
  });
}

export function play(state: RoundState, ...steps: (Action['type'] | [string, Action['type']])[]): RoundState {
  let s = state;
  for (const step of steps) {
    const [playerId, type] = typeof step === 'string' ? ['p', step] : step;
    s = applyAction(s, { playerId, type });
  }
  return s;
}
