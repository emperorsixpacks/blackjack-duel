import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { sendTx } from './dealer-bot.js';
import { dealPda, decodeDeal, delegateDealIx, DUEL_PROGRAM_ID, makePrivateIx, requestSeedIx } from './duel.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Start the private deal for a game created with `privateDeal` (and `init_deal`). Run after the game is delegated.
 * 1. Delegate the seed account to the same TEE validator.  2. Make it private (no wallet can read it).
 * 3. Only then request the VRF seed, so it is never readable. Anyone can do this; the payer only pays fees.
 * `er` must be an authenticated TEE connection for `payer`.
 */
export async function startPrivateDeal(o: { base: Connection; er: Connection; payer: Keypair; gameId: bigint; validator: PublicKey }): Promise<void> {
  await sendTx(o.base, [delegateDealIx(o.payer.publicKey, o.gameId, o.validator)], o.payer);
  const retry = async (ix: ReturnType<typeof makePrivateIx>, what: string) => {
    for (let i = 0; ; i++) {
      try { await sendTx(o.er, [ix], o.payer); return; } catch (e) {
        if (i >= 20) throw new Error(`${what} failed: ${(e as Error).message}`);
        await sleep(1000); // the rollup needs a moment to see a freshly delegated account
      }
    }
  };
  await retry(makePrivateIx(o.gameId), 'make_private');
  await retry(requestSeedIx(o.payer.publicKey, o.gameId), 'request_seed');
}

/** After the game ended and the seed account returned to the base layer: the seed that dealt every round. */
export async function readRevealedSeed(base: Connection, gameId: bigint): Promise<Uint8Array | null> {
  const a = await base.getAccountInfo(dealPda(gameId), 'confirmed');
  if (!a || !a.owner.equals(DUEL_PROGRAM_ID)) return null;
  const d = decodeDeal(a.data);
  return d.ready ? d.seed : null;
}
