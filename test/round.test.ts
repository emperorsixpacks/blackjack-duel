import { describe, expect, it } from 'vitest';
import {
  applyAction, DeckExhaustedError, IllegalActionError, legalActions, startRound,
} from '../src/index.js';
import { play, round, stack } from './helpers.js';

// Single-player deal order: player1, dealerUp, player2, dealerHole, then draws.

describe('dealing and naturals', () => {
  it('deals in order and pays a natural 3:2 without the dealer drawing', () => {
    const s = round('AS 5D KH 9C');
    expect(s.phase).toBe('settled');
    expect(s.dealer.cards).toHaveLength(2);
    const r = s.result!.players[0]!;
    expect(r.hands[0]).toMatchObject({ outcome: 'blackjack', payout: 25 });
    expect(r.net).toBe(15);
    expect(r.finalChips).toBe(25);
  });

  it('floors odd natural payouts', () => {
    expect(round('AS 5D KH 9C', { bet: 5 }).result!.players[0]!.returned).toBe(12); // 5 + floor(7.5)
  });

  it('pushes when both have a natural', () => {
    const s = round('AS KD KH AC');
    expect(s.result!.players[0]!.hands[0]).toMatchObject({ outcome: 'push', payout: 10 });
  });

  it('dealer peeks on ace and ends the round immediately', () => {
    const s = round('9S AD 8H KC');
    expect(s.phase).toBe('settled');
    expect(s.log).toContainEqual({ type: 'peek', dealerBlackjack: true });
    expect(s.result!.players[0]!.hands[0]).toMatchObject({ outcome: 'lose', payout: 0 });
    expect(legalActions(s, 'p')).toEqual([]);
  });

  it('peeks on a ten and continues when the dealer has no natural', () => {
    const s = round('9S KD 8H 7C');
    expect(s.log).toContainEqual({ type: 'peek', dealerBlackjack: false });
    expect(s.phase).toBe('playerTurns');
    expect(play(s, 'stand').result!.players[0]!.hands[0]!.outcome).toBe('push'); // 17 v 17
  });
});

describe('hit / stand / dealer play', () => {
  it('player bust loses and the dealer does not draw', () => {
    const s = play(round('KS 6D 6H 9C KD'), 'hit');
    expect(s.result!.players[0]!.hands[0]!.outcome).toBe('bust');
    expect(s.dealer.cards).toHaveLength(2);
    expect(s.dealer.holeRevealed).toBe(true);
  });

  it('dealer draws to 17+ (win / lose / bust)', () => {
    expect(play(round('KS 6D 9H 9C 5H'), 'stand').result!.players[0]!.hands[0]!.outcome).toBe('lose'); // 19 v 20
    const bust = play(round('KS 6D 9H 9C KH'), 'stand');
    expect(bust.result).toMatchObject({ dealerBust: true });
    expect(bust.result!.players[0]!.hands[0]).toMatchObject({ outcome: 'win', payout: 20 });
  });

  it('dealer stands on soft 17 by default and hits it under H17', () => {
    const deck = 'KS AD 9H 6C 2S';
    const s17 = play(round(deck), 'stand');
    expect(s17.dealer.cards).toHaveLength(2);
    expect(s17.result!.players[0]!.hands[0]!.outcome).toBe('win'); // 19 v 17

    const h17 = play(round(deck, { rules: { dealerHitsSoft17: true } }), 'stand');
    expect(h17.dealer.cards).toHaveLength(3);
    expect(h17.result!.players[0]!.hands[0]!.outcome).toBe('push'); // 19 v 19
  });

  it('auto-stands on 21', () => {
    const s = play(round('5S 6D 6H KC 10D KS'), 'hit');
    expect(s.phase).toBe('settled');
    expect(s.result!.players[0]!.hands[0]).toMatchObject({ outcome: 'win', payout: 20 }); // 21 is not a natural
  });

  it('throws DeckExhaustedError rather than inventing cards', () => {
    expect(() => play(round('KS 6D 9H 9C'), 'stand')).toThrow(DeckExhaustedError);
  });
});

describe('double down', () => {
  it('doubles the bet, takes one card, and stands', () => {
    const s = play(round('5S 6D 6H KC 9H KS', { chips: 10 }), 'double');
    expect(s.phase).toBe('settled');
    expect(s.result!.players[0]).toMatchObject({ totalBet: 20, returned: 40, net: 20, finalChips: 40 });
  });

  it('is unavailable without chips or with three cards', () => {
    expect(legalActions(round('5S 6D 6H KC 9H KS', { chips: 9 }), 'p')).not.toContain('double');
    const s = play(round('2S 6D 3H KC 2D 9H KS', { chips: 50 }), 'hit');
    expect(legalActions(s, 'p')).toEqual(['hit', 'stand']);
  });

  it('can bust', () => {
    const s = play(round('10S 6D 6H KC KH', { chips: 10 }), 'double');
    expect(s.result!.players[0]!.hands[0]!.outcome).toBe('bust');
    expect(s.result!.players[0]!.net).toBe(-20);
  });
});

describe('split', () => {
  it('splits into independent hands, each dealt one card, resolved separately', () => {
    let s = round('8S 6D 8H KC 3S KD 9D KS', { chips: 10 });
    expect(legalActions(s, 'p')).toContain('split');
    s = play(s, 'split');
    expect(s.players[0]!.hands.map((h) => h.cards.map((c) => c.rank))).toEqual([['8', '3'], ['8', 'K']]);
    expect(s.players[0]!.chips).toBe(0);
    expect(s.turn).toEqual({ player: 0, hand: 0 });
    s = play(s, 'hit', 'stand', 'stand');
    expect(s.result!.players[0]).toMatchObject({ totalBet: 20, returned: 40, net: 20 });
    expect(s.result!.players[0]!.hands.map((h) => h.outcome)).toEqual(['win', 'win']);
  });

  it('allows splitting different ten-value ranks', () => {
    expect(legalActions(round('KS 6D QH 9C 2S', { chips: 10 }), 'p')).toContain('split');
  });

  it('requires a pair and enough chips', () => {
    expect(legalActions(round('8S 6D 9H KC', { chips: 10 }), 'p')).not.toContain('split');
    expect(legalActions(round('8S 6D 8H KC', { chips: 9 }), 'p')).not.toContain('split');
  });

  it('split aces get exactly one card each and 21 is not a natural', () => {
    const s = play(round('AS 6D AH 9C KS 5D 4H', { chips: 10 }), 'split');
    expect(s.phase).toBe('settled');
    expect(s.result!.players[0]!.hands[0]).toMatchObject({ outcome: 'win', payout: 20 }); // A+K, 21 v 19
    expect(s.result!.players[0]!.hands[1]!.outcome).toBe('lose'); // soft 16
  });

  it('honours maxHands and doubleAfterSplit', () => {
    const deck = '8S 6D 8H KC 8D 8C 2S 2S 2S 2S';
    let s = play(round(deck, { chips: 100, rules: { maxHands: 2 } }), 'split');
    expect(legalActions(s, 'p')).not.toContain('split');
    s = play(round(deck, { chips: 100 }), 'split');
    expect(legalActions(s, 'p')).toContain('split');
    s = play(round(deck, { chips: 100, rules: { doubleAfterSplit: false } }), 'split');
    expect(legalActions(s, 'p')).not.toContain('double');
  });

  it('a double after split plays out per hand', () => {
    const s = play(round('8S 6D 8H KC 3S 2D 9D 9H KS', { chips: 20 }), 'split', 'double', 'stand');
    // hand1 8,3 + 9 = 20 (bet 20); hand2 8,2 stands at 10; dealer 16+K bust
    expect(s.result!.players[0]!.hands.map((h) => [h.bet, h.outcome])).toEqual([[20, 'win'], [10, 'win']]);
  });
});

describe('turn order, validation, immutability', () => {
  const two = () =>
    startRound({
      players: [{ id: 'a', bet: 10, chips: 0 }, { id: 'b', bet: 10, chips: 0 }],
      deck: stack('9S 8S 6D 9H 8H KC KS'),
    });

  it('plays seats in order', () => {
    let s = two();
    expect(legalActions(s, 'b')).toEqual([]);
    expect(() => applyAction(s, { playerId: 'b', type: 'stand' })).toThrow(IllegalActionError);
    s = applyAction(s, { playerId: 'a', type: 'stand' });
    expect(s.turn).toEqual({ player: 1, hand: 0 });
    s = applyAction(s, { playerId: 'b', type: 'stand' });
    expect(s.result!.players.map((p) => p.hands[0]!.outcome)).toEqual(['win', 'win']);
  });

  it('rejects illegal actions and actions after settlement', () => {
    const s = round('9S 6D 8H KC 5D 5D', { chips: 0 });
    expect(() => play(s, 'double')).toThrow(IllegalActionError);
    expect(() => play(s, 'split')).toThrow(IllegalActionError);
    const done = play(s, 'stand');
    expect(() => play(done, 'hit')).toThrow(IllegalActionError);
  });

  it('never mutates the state passed in', () => {
    const s = round('5S 6D 6H KC 9H KS', { chips: 10 });
    const before = JSON.stringify(s);
    applyAction(s, { playerId: 'p', type: 'double' });
    expect(JSON.stringify(s)).toBe(before);
  });

  it('validates configuration', () => {
    const deck = stack('9S 6D 8H KC');
    expect(() => startRound({ players: [], deck })).toThrow();
    expect(() => startRound({ players: [{ id: 'a', bet: 0, chips: 0 }], deck })).toThrow();
    expect(() => startRound({ players: [{ id: 'a', bet: 1.5, chips: 0 }], deck })).toThrow();
    expect(() => startRound({ players: [{ id: 'a', bet: 1, chips: 0 }, { id: 'a', bet: 1, chips: 0 }], deck })).toThrow();
  });
});
