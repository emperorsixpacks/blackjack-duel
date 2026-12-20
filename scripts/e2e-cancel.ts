// Base-layer check of the escrow refund path: create + fund the house, nobody joins, cancel, everyone is refunded.
//   SOLANA_KEYPAIR=~/.config/solana/bj-devnet.json npx tsx scripts/e2e-cancel.ts
import { readFileSync } from 'node:fs';
import { Connection, Keypair, SystemProgram, Transaction, type TransactionInstruction } from '@solana/web3.js';
import { cancelGameIx, createGameIx, decodeGame, fundHouseIx, gamePda, STATUS, vaultPda } from '../src/chain/index.js';

const conn = new Connection('https://api.devnet.solana.com', 'confirmed');
const dealer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME!), 'utf8'))));
const creator = Keypair.generate();
const gameId = BigInt(Date.now());
async function send(ixs: TransactionInstruction[], signers: Keypair[]) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0]!.publicKey;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
  tx.recentBlockhash = blockhash;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize());
  const r = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
  if (r.value.err) throw new Error(JSON.stringify(r.value.err));
}
await send([SystemProgram.transfer({ fromPubkey: dealer.publicKey, toPubkey: creator.publicKey, lamports: 20_000_000 })], [dealer]);
await send([createGameIx({ creator: creator.publicKey, gameId, dealer: dealer.publicKey, bankroll: 1000n, minBet: 10n, maxBet: 100n, maxRounds: 3, lamportsPerChip: 1000n, houseStake: 2_000_000n })], [creator]);
await send([fundHouseIx(dealer.publicKey, gameId)], [dealer]);
console.log('vault holds', await conn.getBalance(vaultPda(gameId)));
const g = decodeGame((await conn.getAccountInfo(gamePda(gameId)))!.data);
const keeper = Keypair.generate();
await send([SystemProgram.transfer({ fromPubkey: dealer.publicKey, toPubkey: keeper.publicKey, lamports: 1_000_000 })], [dealer]);
const [c0, d0] = (await Promise.all([creator, dealer].map((k) => conn.getBalance(k.publicKey)))) as [number, number];
// a stranger cannot cancel
let rejected = false;
try { await send([cancelGameIx(keeper.publicKey, gameId, g)], [keeper]); } catch { rejected = true; }
await send([cancelGameIx(creator.publicKey, gameId, g)], [creator]);
const [c1, d1] = (await Promise.all([creator, dealer].map((k) => conn.getBalance(k.publicKey)))) as [number, number];
const after = decodeGame((await conn.getAccountInfo(gamePda(gameId)))!.data);
const ok = rejected && after.status === STATUS.settled && (await conn.getBalance(vaultPda(gameId))) === 0 && d1 - d0 === 2_000_000 && c1 - c0 >= 1_000_000 - 10_000;
console.log({ rejected, status: after.status, creatorGain: c1 - c0, dealerGain: d1 - d0 });
console.log(ok ? 'PASS: cancel refunds creator and house, stranger rejected' : 'FAIL');
process.exit(ok ? 0 : 1);
