// Real devnet round trip: commit -> request VRF -> wait for oracle -> verify against chain.
import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { bytesToHex, randomBytes } from '@noble/hashes/utils.js';
import { commitmentOf } from '../src/index.js';
import { OnChainVrf, verifyVrfOnChain, web3Client } from '../src/chain/index.js';

const programId = new PublicKey(process.env.BJ_VRF_PROGRAM_ID!);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME!), 'utf8'))));
const client = web3Client(new Connection(process.env.SOLANA_RPC ?? 'https://api.devnet.solana.com', 'confirmed'), payer);

const commitment = commitmentOf(randomBytes(32), `smoke-${Date.now()}`);
console.log('commitment', bytesToHex(commitment));
const t0 = Date.now();
const vrf = await new OnChainVrf({ client, programId, payer: payer.publicKey, timeoutMs: 60_000 }).request(commitment);
console.log(`randomness ${bytesToHex(vrf.randomness)} after ${Date.now() - t0}ms\nref ${vrf.ref}`);
console.log('verify', await verifyVrfOnChain({ commitment: bytesToHex(commitment), vrf: { randomness: bytesToHex(vrf.randomness), ref: vrf.ref } }, client, programId));
process.exit(0);
