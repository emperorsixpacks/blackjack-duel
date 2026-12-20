import { describe, expect, it } from 'vitest';
import {
  act, applyAction, createDeck, createMatch, legalActions, playMatch, seededRandom, shuffle,
  startNextRound, startRound, type RoundState,
} from '../src/index.js';

const cfg = { players: [{ id: 'a', bankroll: 1_000_000 }], maxRounds: 300, minBet: 10, maxBet: 100 };

describe('simulation', () => {
  it('is deterministic: same seed, same match', () => {
    const run = (seed: number) => playMatch(cfg, seededRandom(seed));
    expect(run(1)).toEqual(run(1));
    expect(run(1).bankrolls).not.toEqual(run(2).bankrolls);
  });

  it('conserves chips: final bankroll = start + sum of round nets', () => {
    const m = playMatch(cfg, seededRandom(3));
    const nets = m.history.reduce((n, r) => n + r.players[0]!.net, 0);
    expect(m.bankrolls.a).toBe(1_000_000 + nets);
    expect(m.roundsPlayed).toBe(300);
  });

  it('basic strategy lands near the expected house edge', () => {
    const m = playMatch({ ...cfg, maxRounds: 8_000 }, seededRandom(99));
    const edge = (m.bankrolls.a! - 1_000_000) / (8_000 * 10);
    expect(edge).toBeGreaterThan(-0.04);
    expect(edge).toBeLessThan(0.02);
  });

  it('fuzz: random legal play never breaks invariants', () => {
    const rnd = seededRandom(2024);
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      let s: RoundState = startRound({
        players: [{ id: 'a', bet: 10, chips: 500 }, { id: 'b', bet: 10, chips: 500 }],
        deck: shuffle(createDeck(), rnd),
      });
      while (s.phase === 'playerTurns') {
        const id = s.players[s.turn!.player]!.id;
        const legal = legalActions(s, id);
        expect(legal.length).toBeGreaterThan(0);
        const type = legal[rnd.nextInt(legal.length)]!;
        seen.add(type);
        s = applyAction(s, { playerId: id, type });
      }
      const dealt = s.players.reduce((n, p) => n + p.hands.reduce((m, h) => m + h.cards.length, 0), 0);
      expect(dealt + s.dealer.cards.length + s.shoe.length).toBe(52);
      for (const p of s.result!.players) {
        expect(p.net).toBe(p.returned - p.totalBet);
        expect(p.finalChips).toBe(510 + p.net) // 500 spare chips + the 10 opening bet;
      }
    }
    expect([...seen].sort()).toEqual(['double', 'hit', 'split', 'stand']);
  });
});
