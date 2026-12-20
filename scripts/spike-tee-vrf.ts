// SPIKE: on MagicBlock's TEE devnet rollup, can (1) the VRF oracle write a seed into a delegated account,
// (2) that account be made unreadable to every wallet, (3) the program still read it and publish only a derived
// value, and (4) the state commit back to the base layer so the derivation can be audited afterwards?
//   SOLANA_KEYPAIR=~/.config/solana/bj-devnet.json npx tsx scripts/spike-tee-vrf.ts
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import nacl from 'tweetnacl';
import { Connection, Keypair, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import {
  DELEGATION_PROGRAM_ID, delegateBufferPdaFromDelegatedAccountAndOwnerProgram, delegationMetadataPdaFromDelegatedAccount,
  delegationRecordPdaFromDelegatedAccount, getAuthToken, permissionPdaFromAccount, PERMISSION_PROGRAM_ID, MAGIC_PROGRAM_ID, EPHEMERAL_VAULT_ID,
  MAGIC_CONTEXT_ID,
} from '@magicblock-labs/ephemeral-rollups-sdk';
import { sendTx } from '../src/chain/dealer-bot.js';
import { SLOT_HASHES, VRF_PROGRAM_ID } from '../src/chain/onchain-vrf.js';

const PROGRAM = new PublicKey('EcqbtN8TYdKWQT42h836rgKDK1tgVNnP6G5fwSCKvTqD');
const TEE = 'https://devnet-tee.magicblock.app';
const EPHEMERAL_QUEUE = new PublicKey('5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc');
const BASE = new Connection('https://api.devnet.solana.com', 'confirmed');
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME!), 'utf8'))));
const id = BigInt(Date.now());
const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const seedPda = PublicKey.findProgramAddressSync([Buffer.from('seed'), u64(id)], PROGRAM)[0];
const disc = (n: string) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const k = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log(...a);


const outPda = PublicKey.findProgramAddressSync([Buffer.from('pub'), u64(id)], PROGRAM)[0];
const delegateKeys = (pda: PublicKey, validator: PublicKey) => [
  k(payer.publicKey, false, true), k(delegateBufferPdaFromDelegatedAccountAndOwnerProgram(pda, PROGRAM), true),
  k(delegationRecordPdaFromDelegatedAccount(pda), true), k(delegationMetadataPdaFromDelegatedAccount(pda), true), k(pda, true),
  k(PROGRAM), k(DELEGATION_PROGRAM_ID), k(SystemProgram.programId), k(validator)];
const ix = (name: string, keys: ReturnType<typeof k>[], extra: Buffer = Buffer.alloc(0)) => new TransactionInstruction({ programId: PROGRAM, data: Buffer.concat([disc(name), extra]), keys });

await sendTx(BASE, [ix('init', [k(payer.publicKey, true, true), k(seedPda, true), k(outPda, true), k(SystemProgram.programId)], u64(id))], payer);
log('1. seed + output accounts created on base');
const validator = new PublicKey((await (await fetch(TEE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}' })).json() as any).result.identity);
await sendTx(BASE, [ix('delegate_seed', delegateKeys(seedPda, validator), u64(id))], payer);
await sendTx(BASE, [ix('delegate_out', delegateKeys(outPda, validator), u64(id))], payer);
log('2. both delegated to the TEE validator', validator.toBase58());

const { token } = await getAuthToken(TEE, payer.publicKey, async (m) => nacl.sign.detached(m, payer.secretKey));
const ER = new Connection(`${TEE}?token=${token}`, 'confirmed');
await sleep(5000);
const identityPda = PublicKey.findProgramAddressSync([Buffer.from('identity')], PROGRAM)[0];
await sendTx(ER, [ix('request', [k(payer.publicKey, true, true), k(seedPda, true), k(EPHEMERAL_QUEUE, true), k(identityPda), k(VRF_PROGRAM_ID), k(SLOT_HASHES), k(SystemProgram.programId)], u64(id))], payer);
log('3. randomness requested inside the TEE rollup');
let seed: Buffer | null = null;
for (let i = 0; i < 60 && !seed; i++) {
  const a = await ER.getAccountInfo(seedPda, 'confirmed');
  if (a && a.data[8 + 32] === 1) seed = Buffer.from(a.data.subarray(8, 40)); else await sleep(1000);
}
if (!seed) { log('FAIL: no VRF callback in 60 s'); process.exit(1); }
log('   VRF seed delivered inside the rollup (readable by us right now, before it is made private)');

await sendTx(ER, [ix('make_private', [k(seedPda, true), k(permissionPdaFromAccount(seedPda), true), k(EPHEMERAL_VAULT_ID, true), k(MAGIC_PROGRAM_ID), k(PERMISSION_PROGRAM_ID)], u64(id))], payer);
log('4. permission created: private, no members');
await sleep(2500);
let hidden = false; let seen = '';
try { const a = await ER.getAccountInfo(seedPda, 'confirmed'); seen = a ? 'READABLE' : 'null'; hidden = !a || !Buffer.from(a.data.subarray(8, 40)).equals(seed); } catch (e) { seen = 'error: ' + String((e as Error).message).slice(0, 80); hidden = true; }
log('5. read of the private seed account by the payer (non-member):', seen, hidden ? '-> hidden' : '-> LEAK');

let derived: Buffer | null = null; let deriveErr = '';
try {
  await sendTx(ER, [ix('derive_public', [k(seedPda), k(outPda, true)], u64(id))], payer);
  derived = Buffer.from((await ER.getAccountInfo(outPda, 'confirmed'))!.data.subarray(8, 40));
} catch (e) { deriveErr = (e as Error).message; }
log('6. program read the private seed and wrote a derived public value:', derived ? derived.toString('hex').slice(0, 16) + '…' : 'FAILED ' + deriveErr);

await sendTx(ER, [ix('finish', [k(payer.publicKey, true, true), k(seedPda, true), k(outPda, true), k(MAGIC_PROGRAM_ID), k(MAGIC_CONTEXT_ID, true)])], payer);
let back: Awaited<ReturnType<typeof BASE.getAccountInfo>> = null;
for (let i = 0; i < 60; i++) { back = await BASE.getAccountInfo(seedPda, 'confirmed'); if (back?.owner.equals(PROGRAM)) break; await sleep(1000); }
const onBase = back?.owner.equals(PROGRAM) ? Buffer.from(back.data.subarray(8, 40)) : null;
const expected = createHash('sha256').update(Buffer.concat([Buffer.from('spike/card/v1'), seed])).digest();
log('7. undelegated; seed on base equals the VRF seed:', !!onBase?.equals(seed), '| derived value equals sha256(domain || seed):', !!derived?.equals(expected));
const ok = hidden && !!derived && derived.equals(expected) && !!onBase?.equals(seed);
log(ok ? 'PASS: VRF seed delivered in the TEE, hidden from wallets, usable by the program, auditable after the match' : 'FAIL');
process.exit(ok ? 0 : 1);
