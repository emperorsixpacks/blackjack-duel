import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { type Card, createDeck } from '../cards.js';
import { type RandomSource, shuffle } from '../random.js';

/**
 * Deck derivation spec (v1). Anyone can re-run this to check a deck.
 *
 *   commitment = SHA256("bjduel/commit/v1" ‖ secret(32) ‖ matchId)
 *   seed       = SHA256("bjduel/seed/v1"   ‖ vrf(32)    ‖ secret(32))
 *   deckSeed   = SHA256("bjduel/deck/v1"   ‖ seed       ‖ u32be(round))
 *   stream     = SHA256(deckSeed ‖ u32be(k)) for k = 0,1,2…  (read as big-endian u32 words)
 *   deck       = Fisher–Yates over createDeck(1), j = unbiased uniform(i+1) by rejection sampling
 */

const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const tag = (s: string) => utf8ToBytes(s);

export const commitmentOf = (secret: Uint8Array, matchId: string) =>
  sha256(concatBytes(tag('bjduel/commit/v1'), secret, utf8ToBytes(matchId)));

export const seedOf = (vrf: Uint8Array, secret: Uint8Array) =>
  sha256(concatBytes(tag('bjduel/seed/v1'), vrf, secret));

/** Deterministic RandomSource over a SHA-256 counter stream. */
export function hashRandom(deckSeed: Uint8Array): RandomSource {
  let block = new Uint8Array(0);
  let counter = 0;
  let offset = 0;
  const word = (): number => {
    if (offset + 4 > block.length) {
      block = sha256(concatBytes(deckSeed, u32(counter++)));
      offset = 0;
    }
    const w = ((block[offset]! << 24) | (block[offset + 1]! << 16) | (block[offset + 2]! << 8) | block[offset + 3]!) >>> 0;
    offset += 4;
    return w;
  };
  return {
    nextInt(n: number): number {
      const limit = Math.floor(4294967296 / n) * n; // reject the biased tail
      let w = word();
      while (w >= limit) w = word();
      return w % n;
    },
  };
}

export function deriveDeck(seed: Uint8Array, round: number): Card[] {
  const deckSeed = sha256(concatBytes(tag('bjduel/deck/v1'), seed, u32(round)));
  return shuffle(createDeck(1), hashRandom(deckSeed));
}
