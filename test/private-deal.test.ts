import { describe, expect, it } from 'vitest';
import { privateDeck } from '../src/chain/duel.js';

describe('private deck derivation', () => {
  it('matches the Rust vector (game.rs: private_deck_is_a_permutation_…)', () => {
    expect(privateDeck(new Uint8Array(32).fill(7), 42n, 0).slice(0, 12)).toEqual([2, 38, 12, 21, 49, 10, 4, 11, 20, 15, 7, 23]);
  });
  it('is a permutation of the 52 cards and depends on seed, game and round', () => {
    const d = privateDeck(new Uint8Array(32).fill(7), 42n, 0);
    expect([...d].sort((a, b) => a - b)).toEqual(Array.from({ length: 52 }, (_, i) => i));
    expect(privateDeck(new Uint8Array(32).fill(8), 42n, 0)).not.toEqual(d);
    expect(privateDeck(new Uint8Array(32).fill(7), 42n, 1)).not.toEqual(d);
  });
});
