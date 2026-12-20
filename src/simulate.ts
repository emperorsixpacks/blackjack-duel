import { createDeck } from './cards.js';
import { act, type MatchConfig, type MatchState, createMatch, startNextRound } from './match.js';
import { type RandomSource, shuffle } from './random.js';
import type { ActionType, RoundState } from './round.js';
import { basicStrategy } from './strategy.js';

export type Strategy = (state: RoundState) => ActionType;
export type BetPolicy = (playerId: string, match: MatchState) => number;

/** Flat minimum bet. */
export const minBetPolicy: BetPolicy = (_id, m) => Math.min(m.config.minBet, m.bankrolls[_id] ?? 0);

/**
 * Plays a whole match with simulated players. All randomness comes from `random`,
 * so the same seed + config always yields the same MatchState.
 */
export function playMatch(
  config: MatchConfig,
  random: RandomSource,
  opts: { strategy?: Strategy; betPolicy?: BetPolicy } = {},
): MatchState {
  const strategy = opts.strategy ?? basicStrategy;
  const betPolicy = opts.betPolicy ?? minBetPolicy;
  let m = createMatch(config);
  while (m.status !== 'finished') {
    const bets: Record<string, number> = {};
    for (const p of config.players) bets[p.id] = betPolicy(p.id, m);
    m = startNextRound(m, bets, shuffle(createDeck(1), random));
    while (m.status === 'inRound') {
      const round = m.round!;
      const player = round.players[round.turn!.player]!;
      m = act(m, { type: strategy(round), playerId: player.id });
    }
  }
  return m;
}
