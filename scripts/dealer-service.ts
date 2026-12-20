// Standalone on-chain dealer service (see src/chain/service.ts). `npm run serve` starts this too when configured.
//   BJ_VRF_PROGRAM_ID=... SOLANA_KEYPAIR=~/.config/solana/bj-devnet.json [GROQ_API_KEY=...] PORT=8787 npx tsx scripts/dealer-service.ts
import { readFileSync } from 'node:fs';
import { Keypair, PublicKey } from '@solana/web3.js';
import { startChainService } from '../src/chain/service.js';
import { groqFromEnv } from '../src/dealer/groq.js';

const dealer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME!), 'utf8'))));
const { port } = await startChainService({
  dealer, vrfProgram: new PublicKey(process.env.BJ_VRF_PROGRAM_ID!), chat: groqFromEnv(), port: Number(process.env.PORT ?? 8787),
  maxHouseLamports: process.env.MAX_HOUSE_LAMPORTS ? BigInt(process.env.MAX_HOUSE_LAMPORTS) : undefined,
  maxGames: process.env.MAX_GAMES ? Number(process.env.MAX_GAMES) : undefined,
});
console.log(`on-chain dealer service for ${dealer.publicKey.toBase58()} on :${port}`);
