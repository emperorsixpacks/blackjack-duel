import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js';
import type { RandomnessSource, VrfResult } from './session.js';

/**
 * DEV ONLY. Stands in for MagicBlock VRF: unpredictable to anyone without `key`, but NOT verifiable,
 * so it provides no fairness guarantee. Replace with the on-chain source before real wagering.
 */
export class MockVrf implements RandomnessSource {
  constructor(private readonly key: Uint8Array = randomBytes(32), private readonly delayMs = 0) {}

  async request(callerSeed: Uint8Array): Promise<VrfResult> {
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    return { randomness: hmac(sha256, this.key, callerSeed), ref: `mock:${bytesToHex(callerSeed).slice(0, 12)}` };
  }
}
