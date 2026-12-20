import type { Card } from './cards.js';

/**
 * The ONLY source of nondeterminism. The engine itself never calls this: callers
 * use it (or VRF output later) to produce a deck, then hand that deck to the engine.
 */
export interface RandomSource {
  /** Uniform integer in [0, maxExclusive). */
  nextInt(maxExclusive: number): number;
}

/** Fisher–Yates. Returns a new array; the input is untouched. */
export function shuffle(cards: readonly Card[], random: RandomSource): Card[] {
  const a = [...cards];
  for (let i = a.length - 1; i > 0; i--) {
    const j = random.nextInt(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** Deterministic PRNG (mulberry32) for tests and simulations. Not for production randomness. */
export function seededRandom(seed: number): RandomSource {
  let s = seed >>> 0;
  return {
    nextInt(maxExclusive: number): number {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * maxExclusive);
    },
  };
}
