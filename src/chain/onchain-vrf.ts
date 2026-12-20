import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction,
} from '@solana/web3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import type { RandomnessSource, VrfResult } from '../fair/session.js';
import type { Transcript } from '../fair/verify.js';
import idl from './bj_vrf.idl.json' with { type: 'json' };

/** MagicBlock VRF constants (docs.magicblock.gg, VRF quickstart). Devnet and mainnet share the queue. */
export const VRF_PROGRAM_ID = new PublicKey('Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz');
export const DEFAULT_BASE_QUEUE = new PublicKey('Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh');
export const SLOT_HASHES = new PublicKey('SysvarS1otHashes111111111111111111111111111');

const ix = (name: string) => idl.instructions.find((i) => i.name === name)!;
const MATCH_SEED = Buffer.from('match');
const IDENTITY_SEED = Buffer.from('identity');

export const matchPda = (programId: PublicKey, commitment: Uint8Array) =>
  PublicKey.findProgramAddressSync([MATCH_SEED, commitment], programId)[0];

export function buildRequestIx(o: {
  programId: PublicKey; payer: PublicKey; commitment: Uint8Array; oracleQueue?: PublicKey;
}): TransactionInstruction {
  if (o.commitment.length !== 32) throw new Error('commitment must be 32 bytes');
  const programIdentity = PublicKey.findProgramAddressSync([IDENTITY_SEED], o.programId)[0];
  // Account order and flags come from the generated IDL (chain/ → src/chain/bj_vrf.idl.json).
  const meta: Record<string, { pubkey: PublicKey }> = {
    payer: { pubkey: o.payer },
    match_randomness: { pubkey: matchPda(o.programId, o.commitment) },
    oracle_queue: { pubkey: o.oracleQueue ?? DEFAULT_BASE_QUEUE },
    system_program: { pubkey: SystemProgram.programId },
    program_identity: { pubkey: programIdentity },
    vrf_program: { pubkey: VRF_PROGRAM_ID },
    slot_hashes: { pubkey: SLOT_HASHES },
  };
  const def = ix('request_randomness');
  return new TransactionInstruction({
    programId: o.programId,
    keys: def.accounts.map((a: { name: string; writable?: boolean; signer?: boolean }) => ({
      pubkey: meta[a.name]!.pubkey,
      isWritable: !!a.writable,
      isSigner: !!a.signer,
    })),
    data: Buffer.concat([Buffer.from(def.discriminator), Buffer.from(o.commitment)]),
  });
}

export interface MatchRandomnessAccount {
  commitment: Uint8Array;
  requester: PublicKey;
  randomness: Uint8Array;
  fulfilled: boolean;
}

/** Layout: 8 discriminator ‖ commitment(32) ‖ requester(32) ‖ randomness(32) ‖ fulfilled(1) ‖ bump(1). */
export function decodeMatchRandomness(data: Uint8Array): MatchRandomnessAccount {
  const want = Uint8Array.from(idl.accounts.find((a) => a.name.endsWith('MatchRandomness'))!.discriminator);
  if (data.length < 106 || want.some((b, i) => data[i] !== b)) throw new Error('Not a MatchRandomness account');
  return {
    commitment: data.slice(8, 40),
    requester: new PublicKey(data.slice(40, 72)),
    randomness: data.slice(72, 104),
    fulfilled: data[104] === 1,
  };
}

/** The two things the VRF source needs from Solana. Narrow on purpose so it can be faked in tests. */
export interface ChainClient {
  send(ix: TransactionInstruction): Promise<string>;
  getAccountData(key: PublicKey): Promise<Uint8Array | null>;
}

export function web3Client(connection: Connection, payer: Keypair): ChainClient {
  return {
    send: (i) => sendAndConfirmTransaction(connection, new Transaction().add(i), [payer], { commitment: 'confirmed' }),
    getAccountData: async (k) => (await connection.getAccountInfo(k, 'confirmed'))?.data ?? null,
  };
}

export interface OnChainVrfOptions {
  client: ChainClient;
  programId: PublicKey;
  payer: PublicKey;
  oracleQueue?: PublicKey;
  /** Give up after this long (the table then aborts). Oracle fulfilment is normally a few seconds. */
  timeoutMs?: number;
  pollMs?: number;
}

/** RandomnessSource backed by MagicBlock VRF through the `bj_vrf` program. */
export class OnChainVrf implements RandomnessSource {
  constructor(private readonly o: OnChainVrfOptions) {}

  async request(callerSeed: Uint8Array): Promise<VrfResult> {
    const pda = matchPda(this.o.programId, callerSeed);
    const sig = await this.o.client.send(
      buildRequestIx({ programId: this.o.programId, payer: this.o.payer, commitment: callerSeed, oracleQueue: this.o.oracleQueue }),
    );
    const deadline = Date.now() + (this.o.timeoutMs ?? 30_000);
    for (;;) {
      const data = await this.o.client.getAccountData(pda);
      if (data) {
        const acct = decodeMatchRandomness(data);
        if (acct.fulfilled) return { randomness: acct.randomness, ref: `solana:${pda.toBase58()}:${sig}` };
      }
      if (Date.now() >= deadline) throw new Error('VRF randomness not delivered in time');
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 500));
    }
  }
}

/**
 * The step `verifyTranscript` cannot do offline: confirm the randomness in a transcript is exactly what the
 * VRF program delivered on-chain for this commitment.
 */
export async function verifyVrfOnChain(
  t: Pick<Transcript, 'commitment' | 'vrf'>,
  client: Pick<ChainClient, 'getAccountData'>,
  programId: PublicKey,
): Promise<{ ok: boolean; error?: string }> {
  const data = await client.getAccountData(matchPda(programId, hexToBytes(t.commitment)));
  if (!data) return { ok: false, error: 'no on-chain result for this commitment' };
  const acct = decodeMatchRandomness(data);
  if (!acct.fulfilled) return { ok: false, error: 'randomness not delivered yet' };
  if (bytesToHex(acct.randomness) !== t.vrf.randomness) return { ok: false, error: 'transcript VRF value differs from chain' };
  return { ok: true };
}
