import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import type { Card } from '../cards.js';
import { commitmentOf, deriveDeck, seedOf } from './derive.js';

/** One fulfilled randomness request. */
export interface VrfResult {
  /** 32 random bytes produced by the VRF. */
  randomness: Uint8Array;
  /** Where a third party can check it (tx signature / result account). 'mock:…' for the dev source. */
  ref: string;
}

/**
 * The seam for MagicBlock VRF. A real implementation CPIs a request with `callerSeed`
 * (= our commitment, so the result is bound to this match) and resolves with the oracle's callback value.
 */
export interface RandomnessSource {
  request(callerSeed: Uint8Array): Promise<VrfResult>;
}

export interface PublicFairness {
  matchId: string;
  /** Hex. Published BEFORE the randomness is requested. */
  commitment: string;
  vrf: { randomness: string; ref: string } | null;
  /** Hex secret, only after the match is over. */
  reveal: string | null;
}

/**
 * Per-match fairness: the server commits to a secret, a VRF supplies randomness the server could not
 * predict, and decks are derived from both. The server cannot bias the deck (the secret is fixed before
 * the VRF value exists; the VRF value is fixed before the server can see it). Neither side alone knows
 * the deck early, and the secret is revealed at the end so anyone can recompute every round.
 */
export class FairSession {
  private vrf: VrfResult | null = null;
  private seed: Uint8Array | null = null;
  private revealed = false;
  private pending: Promise<void> | null = null;
  readonly commitment: Uint8Array;

  constructor(
    readonly matchId: string,
    private readonly source: RandomnessSource,
    private readonly secret: Uint8Array = randomBytes(32),
  ) {
    this.commitment = commitmentOf(secret, matchId);
  }

  get isReady(): boolean {
    return this.seed !== null;
  }

  /** Requests randomness (once). Safe to call repeatedly. */
  whenReady(): Promise<void> {
    this.pending ??= this.source.request(this.commitment).then((r) => {
      if (r.randomness.length !== 32) throw new Error('VRF must return 32 bytes');
      this.vrf = r;
      this.seed = seedOf(r.randomness, this.secret);
    });
    return this.pending;
  }

  deckFor(round: number): Card[] {
    if (!this.seed) throw new Error('Randomness not ready');
    return deriveDeck(this.seed, round);
  }

  /** Per-card blinding salt for on-chain commitments. Derived from the seed, so it is revealed with the secret. */
  saltFor(round: number, index: number): Uint8Array {
    if (!this.seed) throw new Error('Randomness not ready');
    return sha256(concatBytes(utf8ToBytes('bjduel/salt/v1'), this.seed, new Uint8Array([(round >>> 8) & 255, round & 255, index])));
  }

  /** Marks the match over; from now on the secret is published. */
  finish(): void {
    this.revealed = true;
  }

  public(): PublicFairness {
    return {
      matchId: this.matchId,
      commitment: bytesToHex(this.commitment),
      vrf: this.vrf ? { randomness: bytesToHex(this.vrf.randomness), ref: this.vrf.ref } : null,
      reveal: this.revealed ? bytesToHex(this.secret) : null,
    };
  }
}
