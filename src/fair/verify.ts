import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { act, createMatch, startNextRound, type MatchSettings } from '../match.js';
import type { Action, RoundResult } from '../round.js';
import type { Rules } from '../rules.js';
import { commitmentOf, deriveDeck, seedOf } from './derive.js';

/** Everything needed to recheck a finished match without trusting the server. */
export interface Transcript {
  version: 1;
  matchId: string;
  commitment: string;
  vrf: { randomness: string; ref: string };
  /** The server's secret, revealed after the match. */
  secret: string;
  settings: MatchSettings;
  rules?: Partial<Rules>;
  players: { id: string }[];
  rounds: { bets: Record<string, number>; actions: Action[]; result: RoundResult }[];
  /** Absent when the match ended by forfeit or abort. */
  finalBankrolls: Record<string, number> | null;
}

export interface Verification {
  ok: boolean;
  errors: string[];
}

/**
 * Recompute everything: secret ↔ commitment, decks from (VRF ‖ secret), then replay every recorded bet and
 * action through the engine and compare each round's result. `vrf.ref` must be checked against the chain by
 * the caller (that is the one thing this function cannot do offline).
 */
export function verifyTranscript(t: Transcript): Verification {
  const errors: string[] = [];
  const secret = hexToBytes(t.secret);
  const vrf = hexToBytes(t.vrf.randomness);

  if (bytesToHex(commitmentOf(secret, t.matchId)) !== t.commitment) errors.push('secret does not match commitment');
  const seed = seedOf(vrf, secret);

  let m = createMatch({
    players: t.players.map((p) => ({ id: p.id, bankroll: t.settings.bankroll })),
    maxRounds: t.settings.maxRounds,
    minBet: t.settings.minBet,
    maxBet: t.settings.maxBet,
    rules: t.rules,
  });

  for (const [i, r] of t.rounds.entries()) {
    try {
      m = startNextRound(m, r.bets, deriveDeck(seed, i));
      for (const a of r.actions) m = act(m, a);
      if (m.round?.phase !== 'settled') throw new Error('recorded actions do not finish the round');
      if (JSON.stringify(m.round.result) !== JSON.stringify(r.result)) errors.push(`round ${i + 1}: result differs from replay`);
    } catch (e) {
      errors.push(`round ${i + 1}: ${(e as Error).message}`);
      break;
    }
  }
  if (t.finalBankrolls && JSON.stringify(m.bankrolls) !== JSON.stringify(t.finalBankrolls)) {
    errors.push('final bankrolls differ from replay');
  }
  return { ok: errors.length === 0, errors };
}
