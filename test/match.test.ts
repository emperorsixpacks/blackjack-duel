import { describe, expect, it } from 'vitest';
import { act, createMatch, startNextRound } from '../src/index.js';
import { stack } from './helpers.js';

const duel = (over = {}) =>
  createMatch({
    players: [{ id: 'p1', bankroll: 100 }, { id: 'p2', bankroll: 100 }],
    maxRounds: 2, minBet: 10, maxBet: 50, ...over,
  });
const stand = (m: ReturnType<typeof duel>, ...ids: string[]) =>
  ids.reduce((acc, id) => act(acc, { playerId: id, type: 'stand' }), m);

describe('match', () => {
  it('runs rounds, updates bankrolls, and names a winner', () => {
    let m = duel();
    // p1 19, p2 15, dealer 17
    m = stand(startNextRound(m, { p1: 10, p2: 10 }, stack('KS 8S 7D 9H 7H KC')), 'p1', 'p2');
    expect(m.status).toBe('awaitingBets');
    expect(m.bankrolls).toEqual({ p1: 110, p2: 90 });
    // everyone pushes on 18
    m = stand(startNextRound(m, { p1: 10, p2: 10 }, stack('KS KH QD 8S 8H 8C')), 'p1', 'p2');
    expect(m.status).toBe('finished');
    expect(m.roundsPlayed).toBe(2);
    expect(m.outcome).toEqual({ winners: ['p1'], bankrolls: { p1: 110, p2: 90 } });
  });

  it('reports a draw when bankrolls tie', () => {
    let m = duel({ maxRounds: 1 });
    m = stand(startNextRound(m, { p1: 10, p2: 10 }, stack('KS KH QD 8S 8H 8C')), 'p1', 'p2');
    expect(m.outcome!.winners).toEqual(['p1', 'p2']);
  });

  it('ends early when a player cannot cover the minimum bet', () => {
    let m = duel({ players: [{ id: 'p1', bankroll: 10 }, { id: 'p2', bankroll: 100 }], maxRounds: 5 });
    // p1 15 loses to dealer 17; p2 stands on 19 and wins
    m = stand(startNextRound(m, { p1: 10, p2: 10 }, stack('8S KS 7D 7H 9H KC')), 'p1', 'p2');
    expect(m.bankrolls.p1).toBe(0);
    expect(m.status).toBe('finished');
    expect(m.roundsPlayed).toBe(1);
    expect(m.outcome!.winners).toEqual(['p2']);
  });

  it('validates bets and state', () => {
    const m = duel();
    const deck = stack('KS 8S 7D 9H 7H KC');
    expect(() => startNextRound(m, { p1: 10 }, deck)).toThrow(/Missing bet/);
    expect(() => startNextRound(m, { p1: 5, p2: 10 }, deck)).toThrow(/out of range/);
    expect(() => startNextRound(m, { p1: 51, p2: 10 }, deck)).toThrow(/out of range/);
    expect(() => act(m, { playerId: 'p1', type: 'stand' })).toThrow(/No round/);
    const started = startNextRound(m, { p1: 10, p2: 10 }, deck);
    expect(() => startNextRound(started, { p1: 10, p2: 10 }, deck)).toThrow(/inRound/);
  });

  it('lets a player double/split with their remaining bankroll only', () => {
    let m = duel({ players: [{ id: 'p1', bankroll: 15 }, { id: 'p2', bankroll: 100 }] });
    m = startNextRound(m, { p1: 10, p2: 10 }, stack('5S KS 6D 6H 9H KC'));
    expect(m.round!.players[0]!.chips).toBe(5); // cannot afford to double 10
    expect(() => act(m, { playerId: 'p1', type: 'double' })).toThrow();
  });
});
