import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { OnChainVrf, web3Client } from '../src/chain/index.js';
import { startChainService } from '../src/chain/service.js';
import { PgStore } from '../src/chain/store.js';
import { groqFromEnv } from '../src/dealer/groq.js';
import { startServer } from '../src/server/index.js';

// One process, one port (Render gives a single PORT): WebSocket table (Practice) + HTTP dealer service (Wager).
// Env:
//   PORT                          listen port (default 8080)
//   SOLANA_KEYPAIR_JSON | SOLANA_KEYPAIR   the dealer key as a JSON byte array, or a path to that file (devnet-only key!)
//   BJ_VRF_PROGRAM_ID             deployed VRF binding program (without it: DEV-ONLY mock randomness, Wager tab off)
//   SOLANA_RPC                    base-layer RPC (default devnet)
//   GROQ_API_KEY                  optional, enables the AI dealer
//   DATABASE_URL                  optional Postgres: remembers running on-chain games so a restart resumes their dealer bots
//   ALLOWED_ORIGIN                optional, restrict browser access, comma-separated list (default *)
function loadKey(): Keypair | null {
  const raw = process.env.SOLANA_KEYPAIR_JSON ?? (process.env.SOLANA_KEYPAIR && readFileSync(process.env.SOLANA_KEYPAIR.replace(/^~/, process.env.HOME ?? ''), 'utf8'));
  return raw ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw))) : null;
}
const programId = process.env.BJ_VRF_PROGRAM_ID;
const dealer = loadKey();
let randomness;
if (programId) {
  if (!dealer) throw new Error('SOLANA_KEYPAIR_JSON (or SOLANA_KEYPAIR) is required with BJ_VRF_PROGRAM_ID');
  const connection = new Connection(process.env.SOLANA_RPC ?? 'https://api.devnet.solana.com', 'confirmed');
  randomness = new OnChainVrf({ client: web3Client(connection, dealer), programId: new PublicKey(programId), payer: dealer.publicKey });
  console.log(`Using MagicBlock VRF via program ${programId}`);
} else {
  console.warn('WARNING: no BJ_VRF_PROGRAM_ID set - using MockVrf; decks are not provably fair.');
}

const port = Number(process.env.PORT ?? 8080);
const http = createServer();
await startServer({ server: http, randomness });
if (programId && dealer) {
  await startChainService({ dealer, vrfProgram: new PublicKey(programId), chat: groqFromEnv(), server: http, store: process.env.DATABASE_URL ? new PgStore(process.env.DATABASE_URL) : undefined });
  console.log(process.env.DATABASE_URL ? 'Run state: Postgres (games resume after a restart)' : 'Run state: in memory (a restart drops running games)');
  console.log(`On-chain dealer service for ${dealer.publicKey.toBase58()}`);
} else {
  console.warn('On-chain play is off (set BJ_VRF_PROGRAM_ID and the dealer key to enable the Wager tab).');
}
await new Promise<void>((r) => http.listen(port, r));
console.log(`Blackjack Duel listening on :${port} (WebSocket table + HTTP dealer service)`);
