import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { commitmentOf } from '../src/index.js';
import {
  buildRequestIx, decodeMatchRandomness, matchPda, OnChainVrf, verifyVrfOnChain, VRF_PROGRAM_ID, type ChainClient,
} from '../src/chain/index.js';
import idl from '../src/chain/bj_vrf.idl.json' with { type: 'json' };

const programId = new PublicKey(idl.address);
const payer = Keypair.generate().publicKey;
const commitment = commitmentOf(new Uint8Array(32).fill(1), 'm1');
const randomness = new Uint8Array(32).map((_, i) => i + 1);

function account(fulfilled: boolean, rnd = randomness, disc = idl.accounts[0]!.discriminator) {
  const d = new Uint8Array(106);
  d.set(disc, 0); d.set(commitment, 8); d.set(payer.toBytes(), 40); d.set(rnd, 72); d[104] = fulfilled ? 1 : 0; d[105] = 254;
  return d;
}

describe('instruction encoding', () => {
  const i = buildRequestIx({ programId, payer, commitment });
  it('uses the IDL discriminator + commitment and the IDL account order', () => {
    expect([...i.data.subarray(0, 8)]).toEqual(idl.instructions[0]!.discriminator);
    expect(new Uint8Array(i.data.subarray(8))).toEqual(commitment);
    expect(i.keys.map((k) => [k.isSigner, k.isWritable])).toEqual([[true, true], [false, true], [false, true], [false, false], [false, false], [false, false], [false, false]]);
    expect(i.keys[1]!.pubkey.equals(matchPda(programId, commitment))).toBe(true);
    expect(i.keys[5]!.pubkey.equals(VRF_PROGRAM_ID)).toBe(true);
    expect(i.keys[4]!.pubkey.equals(PublicKey.findProgramAddressSync([Buffer.from('identity')], programId)[0])).toBe(true);
  });
  it('rejects a commitment of the wrong size', () => {
    expect(() => buildRequestIx({ programId, payer, commitment: new Uint8Array(5) })).toThrow();
  });
});

describe('account decoding', () => {
  it('reads the delivered randomness', () => {
    const a = decodeMatchRandomness(account(true));
    expect(a.fulfilled).toBe(true);
    expect(a.randomness).toEqual(randomness);
    expect(a.requester.equals(payer)).toBe(true);
  });
  it('refuses foreign accounts', () => {
    expect(() => decodeMatchRandomness(account(true, randomness, [1, 2, 3, 4, 5, 6, 7, 8]))).toThrow();
    expect(() => decodeMatchRandomness(new Uint8Array(10))).toThrow();
  });
});

describe('OnChainVrf', () => {
  const fake = (states: (Uint8Array | null)[]): ChainClient & { sent: number } => {
    let n = 0;
    const c = { sent: 0, send: async () => (c.sent++, 'SIG'), getAccountData: async () => states[Math.min(n++, states.length - 1)]! };
    return c;
  };

  it('sends the request, polls until fulfilled, and returns a chain reference', async () => {
    const client = fake([null, account(false), account(true)]);
    const vrf = new OnChainVrf({ client, programId, payer, pollMs: 1 });
    const r = await vrf.request(commitment);
    expect(client.sent).toBe(1);
    expect(r.randomness).toEqual(randomness);
    expect(r.ref).toBe(`solana:${matchPda(programId, commitment).toBase58()}:SIG`);
  });

  it('times out so the table can abort', async () => {
    const vrf = new OnChainVrf({ client: fake([account(false)]), programId, payer, pollMs: 1, timeoutMs: 20 });
    await expect(vrf.request(commitment)).rejects.toThrow(/not delivered/);
  });
});

describe('verifyVrfOnChain', () => {
  const t = { commitment: Buffer.from(commitment).toString('hex'), vrf: { randomness: Buffer.from(randomness).toString('hex'), ref: 'x' } };
  const client = (d: Uint8Array | null) => ({ getAccountData: async () => d });
  it('accepts matching chain data and rejects every mismatch', async () => {
    expect(await verifyVrfOnChain(t, client(account(true)), programId)).toEqual({ ok: true });
    expect((await verifyVrfOnChain(t, client(null), programId)).ok).toBe(false);
    expect((await verifyVrfOnChain(t, client(account(false)), programId)).ok).toBe(false);
    expect((await verifyVrfOnChain(t, client(account(true, new Uint8Array(32).fill(9))), programId)).error).toMatch(/differs/);
  });
});
