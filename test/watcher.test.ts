import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { STAGE, STATUS, type GameState } from '../src/chain/duel.js';
import { GameWatcher } from '../src/chain/watcher.js';
import { viewFromGame, cardOf } from '../src/chain/view.js';

const hand = (cards: number[], over = {}) => ({ bet: 10n, payout: 0n, cards, status: 0, doubled: false, outcome: 'lose' as const, ...over });
function game(over: Partial<GameState> = {}, round: Partial<GameState['round']> = {}): GameState {
  return {
    players: [Keypair.generate().publicKey, Keypair.generate().publicKey], dealer: Keypair.generate().publicKey,
    bankrolls: [100n, 100n], bets: [10n, 10n], minBet: 10n, maxBet: 50n, turnDeadline: 0n, gameId: 7n, roundsPlayed: 0, maxRounds: 3,
    nextCard: 5, status: STATUS.inRound, betPlaced: [true, true], houseFunded: true, lamportsPerChip: 1000n, houseStake: 400000n,
    sessionKeys: [], dealerStalled: false,
    round: {
      stage: STAGE.awaitAction, turnPlayer: 0, dealerCards: [5], holeRevealed: false, dealerBlackjack: false,
      players: [{ chips: 90n, hands: [hand([12, 7])] }, { chips: 90n, hands: [hand([8, 6])] }],
      ...round,
    },
    ...over,
  } as GameState;
}

describe('viewFromGame', () => {
  it('shows only the up-card and a face-down slot while the hole card is unrevealed', () => {
    const v = viewFromGame(game(), { you: 'p0' });
    expect(v.phase).toBe('playing');
    expect(v.round!.dealer).toEqual([cardOf(5), null]);
    expect(v.legalActions).toEqual(['hit', 'stand', 'double']);
    expect(v.round!.turn).toEqual({ playerId: 'p0', handIndex: 0 });
    expect(viewFromGame(game(), { you: 'p1' }).legalActions).toEqual([]); // not your turn
  });

  it('builds a round result once settled', () => {
    const g = game({ roundsPlayed: 1, status: STATUS.betting }, {
      stage: STAGE.settled, dealerCards: [5, 12], dealerBlackjack: false,
      players: [{ chips: 110n, hands: [hand([12, 7], { payout: 20n, outcome: 'win' })] }, { chips: 90n, hands: [hand([8, 6])] }],
    });
    const v = viewFromGame(g);
    expect(v.round!.phase).toBe('settled');
    const r = v.round!.result!;
    expect(r.dealerTotal).toBe(16);
    expect(r.players.map((p) => p.net)).toEqual([10, -10]);
  });

  it('maps statuses to phases and declares a winner at the end', () => {
    expect(viewFromGame(game({ status: STATUS.awaitDeck })).phase).toBe('preparing');
    const v = viewFromGame(game({ status: STATUS.settled, bankrolls: [120n, 80n], roundsPlayed: 3 }, { stage: STAGE.settled }));
    expect(v.phase).toBe('finished');
    expect(v.outcome).toMatchObject({ winners: ['p0'], bankrolls: { p0: 120, p1: 80 } });
  });
});

describe('GameWatcher', () => {
  it('turns on-chain changes into dealer lines, and only suggests (never acts)', async () => {
    const g = game({ status: STATUS.inRound });
    const states = [g, { ...g, round: { ...g.round, players: [{ chips: 90n, hands: [hand([12, 7, 3], { status: 2 })] }, g.round.players[1]!] } } as GameState];
    let i = 0;
    const w = new GameWatcher(null, async () => states[Math.min(i++, states.length - 1)]!);
    await w.tick();
    const first = w.line;
    expect(first?.text).toBeTruthy();
    await w.tick();
    expect(w.line!.seq).toBeGreaterThan(first!.seq);
    const s = await w.suggest('hit me', 'p0', null);
    expect(s.intent === null || s.intent.kind === 'action').toBe(true);
  });
});
