import type { Card } from './cards.js';
import { DEFAULT_RULES, type Rules } from './rules.js';
import { type Action, applyAction, type RoundResult, type RoundState, startRound } from './round.js';

/**
 * A match is a fixed number of rounds between the same players, each against the dealer.
 * The winner is whoever holds the most chips at the end (several winners = a draw).
 * Like the round, it is pure: every function returns a new state and takes its deck as input.
 */

/** Table-level knobs shared by every player. */
export interface MatchSettings {
  bankroll: number;
  maxRounds: number;
  minBet: number;
  maxBet: number;
}

export interface MatchConfig {
  players: { id: string; bankroll: number }[];
  maxRounds: number;
  minBet: number;
  maxBet: number;
  rules?: Partial<Rules>;
}

export interface MatchOutcome {
  /** Players tied for the most chips. More than one means a draw. */
  winners: string[];
  bankrolls: Record<string, number>;
}

export interface MatchState {
  config: MatchConfig;
  rules: Rules;
  bankrolls: Record<string, number>;
  roundsPlayed: number;
  status: 'awaitingBets' | 'inRound' | 'finished';
  round: RoundState | null;
  history: RoundResult[];
  outcome: MatchOutcome | null;
}

export function createMatch(config: MatchConfig): MatchState {
  if (config.players.length === 0) throw new Error('A match needs at least one player');
  if (config.minBet < 1 || config.maxBet < config.minBet) throw new Error('Invalid bet limits');
  const bankrolls: Record<string, number> = {};
  for (const p of config.players) {
    if (p.id in bankrolls) throw new Error(`Duplicate player id: ${p.id}`);
    bankrolls[p.id] = p.bankroll;
  }
  const s: MatchState = {
    config,
    rules: { ...DEFAULT_RULES, ...config.rules },
    bankrolls,
    roundsPlayed: 0,
    status: 'awaitingBets',
    round: null,
    history: [],
    outcome: null,
  };
  return config.maxRounds < 1 || !canAllBet(s) ? conclude(s) : s;
}

/** Highest bet a player may place right now. */
export function maxBetFor(match: MatchState, playerId: string): number {
  return Math.min(match.config.maxBet, match.bankrolls[playerId] ?? 0);
}

/** Every player must bet; `bets` maps player id → chips. `deck` is supplied by the randomness layer. */
export function startNextRound(match: MatchState, bets: Record<string, number>, deck: readonly Card[]): MatchState {
  if (match.status !== 'awaitingBets') throw new Error(`Cannot start a round while ${match.status}`);
  const players = match.config.players.map((p) => {
    const bet = bets[p.id];
    if (bet === undefined) throw new Error(`Missing bet for ${p.id}`);
    if (!Number.isInteger(bet) || bet < match.config.minBet || bet > maxBetFor(match, p.id)) {
      throw new Error(`Bet ${bet} out of range for ${p.id}`);
    }
    return { id: p.id, bet, chips: match.bankrolls[p.id]! - bet };
  });
  const round = startRound({ players, deck, rules: match.rules });
  return afterRoundChange({ ...match, status: 'inRound', round });
}

export function act(match: MatchState, action: Action): MatchState {
  if (match.status !== 'inRound' || !match.round) throw new Error('No round in progress');
  return afterRoundChange({ ...match, round: applyAction(match.round, action) });
}

// ---- internals ----

function afterRoundChange(match: MatchState): MatchState {
  const round = match.round!;
  if (round.phase !== 'settled') return match;

  const result = round.result!;
  const bankrolls = { ...match.bankrolls };
  for (const p of result.players) bankrolls[p.id] = p.finalChips;
  const next: MatchState = {
    ...match,
    bankrolls,
    roundsPlayed: match.roundsPlayed + 1,
    history: [...match.history, result],
    status: 'awaitingBets',
  };
  return next.roundsPlayed >= match.config.maxRounds || !canAllBet(next) ? conclude(next) : next;
}

function canAllBet(match: MatchState): boolean {
  return match.config.players.every((p) => match.bankrolls[p.id]! >= match.config.minBet);
}

function conclude(match: MatchState): MatchState {
  const top = Math.max(...Object.values(match.bankrolls));
  const winners = match.config.players.filter((p) => match.bankrolls[p.id] === top).map((p) => p.id);
  return { ...match, status: 'finished', outcome: { winners, bankrolls: { ...match.bankrolls } } };
}
