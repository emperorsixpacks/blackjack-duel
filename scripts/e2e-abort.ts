// Stalled dealer: both players bet, nobody commits the deck. After the deadline anyone aborts, the game is
// undelegated and settled. Each player gets their buy-in back plus a quarter of the house stake (the dealer's bond).
//   SOLANA_KEYPAIR=~/.config/solana/bj-devnet.json npx tsx scripts/e2e-abort.ts
import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from '@solana/web3.js';
import {
  abortStalledIx, createGameIx, decodeGame, delegateGameIx, DUEL_PROGRAM_ID, endGameIx, fundHouseIx, gamePda, joinGameIx, placeBetIx,
  settleIx, STATUS, vaultPda,
} from '../src/chain/index.js';

const BASE = new Connection('https://api.devnet.solana.com', 'confirmed');
const ER_URL = process.env.ER_URL ?? 'https://devnet.magicblock.app';
const ER = new Connection(ER_URL, { commitment: 'confirmed', wsEndpoint: ER_URL.replace('https', 'wss') });
const dealer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME!), 'utf8'))));
const [p0, p1, keeper] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
const gameId = BigInt(Date.now());
const RATE = 1000n, HOUSE = 2_000_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);

async function send(conn: Connection, ixs: TransactionInstruction[], signer: Keypair, label: string) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.sign(signer);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  for (let i = 0; i < 80; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`${label} failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return;
    await sleep(250);
  }
  throw new Error(`${label}: not confirmed`);
}
const readEr = async () => { const a = await ER.getAccountInfo(gamePda(gameId), 'confirmed'); return a ? decodeGame(a.data) : null; };
async function until(label: string, cond: (g: ReturnType<typeof decodeGame>) => boolean, ms = 40_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) { const g = await readEr(); if (g && cond(g)) return g; }
  throw new Error(`timeout: ${label}`);
}

for (const [k, l] of [[p0, 30_000_000], [p1, 5_000_000], [keeper, 3_000_000]] as const) {
  await send(BASE, [SystemProgram.transfer({ fromPubkey: dealer.publicKey, toPubkey: k.publicKey, lamports: l })], dealer, 'fund');
}
await send(BASE, [createGameIx({ creator: p0.publicKey, gameId, dealer: dealer.publicKey, bankroll: 1000n, minBet: 10n, maxBet: 100n, maxRounds: 3, lamportsPerChip: RATE, houseStake: HOUSE })], p0, 'create');
await send(BASE, [fundHouseIx(dealer.publicKey, gameId)], dealer, 'fund_house');
await send(BASE, [joinGameIx(p1.publicKey, gameId)], p1, 'join');
const identity = (await (await fetch(ER_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}' })).json() as any).result.identity;
await send(BASE, [delegateGameIx(dealer.publicKey, gameId, new PublicKey(identity))], dealer, 'delegate');
await until('on rollup', (g) => g.status === STATUS.betting);
log('on the rollup; both players bet, dealer stays silent');
await send(ER, [placeBetIx(p0.publicKey, gameId, 10n)], p0, 'bet0');
await send(ER, [placeBetIx(p1.publicKey, gameId, 10n)], p1, 'bet1');
const waiting = await until('await deck', (g) => g.status === STATUS.awaitDeck);

// too early: must be rejected
let early = false;
try { await send(ER, [abortStalledIx(keeper.publicKey, gameId)], keeper, 'early abort'); } catch { early = true; }
const left = Number(waiting.turnDeadline) * 1000 - Date.now();
log(`abort before the deadline rejected: ${early}; waiting ${Math.max(0, Math.round(left / 1000))}s`);
await sleep(Math.max(0, left) + 3000);
await send(ER, [abortStalledIx(keeper.publicKey, gameId)], keeper, 'abort');
const fin = await until('finished', (g) => g.status === STATUS.finished);
log('aborted on the rollup:', { bankrolls: fin.bankrolls.map(String), bets: fin.bets.map(String) });
await send(ER, [endGameIx(p0.publicKey, gameId)], p0, 'end_game');
let acct = null as Awaited<ReturnType<typeof BASE.getAccountInfo>>;
for (let i = 0; i < 60 && !acct?.owner.equals(DUEL_PROGRAM_ID); i++) { await sleep(1000); acct = await BASE.getAccountInfo(gamePda(gameId), 'confirmed'); }
const final = decodeGame(acct!.data);
const before = await Promise.all([p0, p1, dealer].map((k) => BASE.getBalance(k.publicKey, 'confirmed')));
await send(BASE, [settleIx(keeper.publicKey, gameId, final)], keeper, 'settle');
const after = await Promise.all([p0, p1, dealer].map((k) => BASE.getBalance(k.publicKey, 'confirmed')));
const paid = after.map((a, i) => a - before[i]!);
log('settled:', paid, 'vault left', await BASE.getBalance(vaultPda(gameId)));
const ok = early && paid[0] === 1_500_000 && paid[1] === 1_500_000 && paid[2] === 1_000_000 && (await BASE.getBalance(vaultPda(gameId))) === 0;
log(ok ? 'PASS: stalled dealer aborted; players refunded plus a 25% house-stake slash each' : 'FAIL');
process.exit(ok ? 0 : 1);
