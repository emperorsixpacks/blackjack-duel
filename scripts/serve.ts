import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { OnChainVrf, web3Client } from '../src/chain/index.js';
import { startChainService } from '../src/chain/service.js';
import { groqFromEnv } from '../src/dealer/groq.js';
import { startServer } from '../src/server/index.js';

// Real VRF when configured, otherwise the DEV-ONLY mock (decks are then NOT provably fair).
//   BJ_VRF_PROGRAM_ID=<deployed program>  SOLANA_KEYPAIR=~/.config/solana/id.json  [SOLANA_RPC=https://api.devnet.solana.com]
const programId = process.env.BJ_VRF_PROGRAM_ID;
let randomness;
if (programId) {
  const path = process.env.SOLANA_KEYPAIR;
  if (!path) throw new Error('SOLANA_KEYPAIR is required with BJ_VRF_PROGRAM_ID');
  const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path.replace(/^~/, process.env.HOME ?? ''), 'utf8'))));
  const connection = new Connection(process.env.SOLANA_RPC ?? 'https://api.devnet.solana.com', 'confirmed');
  randomness = new OnChainVrf({ client: web3Client(connection, payer), programId: new PublicKey(programId), payer: payer.publicKey });
  console.log(`Using MagicBlock VRF via program ${programId}`);
} else {
  console.warn('WARNING: no BJ_VRF_PROGRAM_ID set - using MockVrf; decks are not provably fair.');
}

const { port } = await startServer({ port: Number(process.env.PORT ?? 8080), randomness });
console.log(`Blackjack duel server listening on ws://localhost:${port}`);

// One process, both modes: with a VRF program and a dealer key configured, the on-chain dealer service runs too
// (the wallet/wager tab of the web app talks to it).
if (programId) {
  const dealer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME ?? ''), 'utf8'))));
  const svc = await startChainService({ dealer, vrfProgram: new PublicKey(programId), chat: groqFromEnv(), port: Number(process.env.CHAIN_PORT ?? 8787) });
  console.log(`On-chain dealer service for ${dealer.publicKey.toBase58()} on http://localhost:${svc.port}`);
} else {
  console.warn('On-chain play is off (set BJ_VRF_PROGRAM_ID and SOLANA_KEYPAIR to enable the Wager tab).');
}
