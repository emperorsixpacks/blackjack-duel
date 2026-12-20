// Full duel on a MagicBlock Ephemeral Rollup (devnet), with real VRF-derived decks and on-chain commit-reveal.
//   BJ_VRF_PROGRAM_ID=... SOLANA_KEYPAIR=~/.config/solana/bj-devnet.json [ER_URL=https://devnet.magicblock.app] npx tsx scripts/e2e-er.ts
import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from '@solana/web3.js';
import {
  actIx, commitDeckIx, createGameIx, decodeGame, delegateGameIx, DUEL_PROGRAM_ID, endGameIx, fundHouseIx, gamePda, joinGameIx, settleIx, vaultPda, nextDealerMove,
  OnChainVrf, placeBetIx, STAGE, STATUS, web3Client, type GameState,
} from '../src/chain/index.js';
import { applyAction, FairSession, startRound, type ActionType } from '../src/index.js';

const BASE = new Connection('https://api.devnet.solana.com', 'confirmed');
const ER_URL = process.env.ER_URL ?? 'https://devnet.magicblock.app';
const ER = new Connection(ER_URL, { commitment: 'confirmed', wsEndpoint: ER_URL.replace('https', 'wss') });
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p.replace(/^~/, process.env.HOME!), 'utf8'))));
const dealer = load(process.env.SOLANA_KEYPAIR!);
const [p0, p1] = [Keypair.generate(), Keypair.generate()];
const players = [p0, p1];
const gameId = BigInt(Date.now());
const RATE = 1000n; // lamports per chip: a 1000-chip buy-in is 0.001 SOL
const HOUSE = 2_000_000n; // >= 2x a buy-in
const log = (...a: unknown[]) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);
const T0 = Date.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function send(conn: Connection, ixs: TransactionInstruction[], signers: Keypair[], label: string) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0]!.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  for (let i = 0; i < 80; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) {
      const t = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' }).catch(() => null);
      throw new Error(`${label} failed: ${JSON.stringify(st.err)}\n${t?.meta?.logMessages?.slice(-6).join('\n') ?? ''}`);
    }
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
    await sleep(250);
  }
  throw new Error(`${label}: not confirmed`);
}
const readEr = async () => {
  const a = await ER.getAccountInfo(gamePda(gameId), 'confirmed');
  return a ? decodeGame(a.data) : null;
};
async function until(label: string, cond: (g: GameState) => boolean, ms = 40_000) {
  const end = Date.now() + ms;
  for (;;) {
    const g = await readEr();
    if (g && cond(g)) return g;
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}`);
    await sleep(250);
  }
}

// ---- 1. base layer: fund, create, join, fair randomness ----
log('ER endpoint', ER_URL, '| game', gameId.toString(), '| program', DUEL_PROGRAM_ID.toBase58());
await send(BASE, [SystemProgram.transfer({ fromPubkey: dealer.publicKey, toPubkey: p0.publicKey, lamports: 30_000_000 }),
  SystemProgram.transfer({ fromPubkey: dealer.publicKey, toPubkey: p1.publicKey, lamports: 5_000_000 })], [dealer], 'fund');
await send(BASE, [createGameIx({ creator: p0.publicKey, gameId, dealer: dealer.publicKey, bankroll: 1000n, minBet: 10n, maxBet: 100n, maxRounds: 3, lamportsPerChip: RATE, houseStake: HOUSE })], [p0], 'create_game');
await send(BASE, [fundHouseIx(dealer.publicKey, gameId)], [dealer], 'fund_house');
await send(BASE, [joinGameIx(p1.publicKey, gameId)], [p1], 'join_game');
log('created + joined on base layer');

const vrfProgram = new PublicKey(process.env.BJ_VRF_PROGRAM_ID!);
const fair = new FairSession(`er-${gameId}`, new OnChainVrf({ client: web3Client(BASE, dealer), programId: vrfProgram, payer: dealer.publicKey, timeoutMs: 60_000 }));
await fair.whenReady();
log('VRF randomness delivered:', fair.public().vrf!.ref.slice(0, 40) + '…');

// ---- 2. delegate to the rollup ----
const identity = (await (await fetch(ER_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}' })).json() as any).result.identity;
await send(BASE, [delegateGameIx(dealer.publicKey, gameId, new PublicKey(identity))], [dealer], 'delegate_game');
log('delegated to validator', identity);
await until('account on ER', (g) => g.status === STATUS.betting);
log('account visible on the rollup');

// ---- 3. play on the rollup ----
const record: { bets: bigint[]; actions: [number, ActionType][] }[] = [];
let g = (await readEr())!;
let txCount = 0;
const erSend = async (ixs: TransactionInstruction[], signer: Keypair, label: string) => { txCount++; return send(ER, ixs, [signer], label); };

while (g.status !== STATUS.finished) {
  if (g.status === STATUS.betting) {
    record.push({ bets: [], actions: [] });
    for (let i = 0; i < 2; i++) {
      const bet = 10n + BigInt(i) * 10n;
      await erSend([placeBetIx(players[i]!.publicKey, gameId, bet)], players[i]!, `bet p${i}`);
      record.at(-1)!.bets.push(bet);
    }
    g = await until('deck commit request', (x) => x.status === STATUS.awaitDeck);
  }
  const mv = nextDealerMove(g, { signer: dealer.publicKey, fair, nowSec: Math.floor(Date.now() / 1000) });
  if (mv) {
    await erSend([mv], dealer, mv.data.subarray(0, 8).equals(Buffer.from(commitDeckIx(dealer.publicKey, gameId, new Uint8Array(32)).data.subarray(0, 8))) ? 'commit_deck' : 'reveal/timeout');
  } else if (g.status === STATUS.inRound && g.round.stage === STAGE.awaitAction) {
    const pi = g.round.turnPlayer;
    const hand = g.round.players[pi]!.hands.find((h) => h.status === 0)!;
    const total = (() => { let s = 0, a = 0; for (const c of hand.cards) { const r = c % 13; if (r === 0) { a++; s += 1; } else s += r >= 9 ? 10 : r + 1; } return a && s + 10 <= 21 ? s + 10 : s; })();
    const action: ActionType = total < 17 ? 'hit' : 'stand';
    await erSend([actIx(players[pi]!.publicKey, gameId, action)], players[pi]!, `act p${pi}`);
    record.at(-1)!.actions.push([pi, action]);
  }
  const prevRounds = g.roundsPlayed;
  g = (await readEr())!;
  if (g.roundsPlayed > prevRounds) log(`round ${g.roundsPlayed} settled on-chain: bankrolls ${g.bankrolls.join(' / ')}`);
}
log(`match finished on the rollup: ${txCount} transactions, final bankrolls ${g.bankrolls.join(' / ')}`);

// ---- 4. commit + undelegate back to Solana ----
await erSend([endGameIx(p0.publicKey, gameId)], p0, 'end_game');
let baseAcct = null as Awaited<ReturnType<typeof BASE.getAccountInfo>>;
for (let i = 0; i < 60; i++) {
  baseAcct = await BASE.getAccountInfo(gamePda(gameId), 'confirmed');
  if (baseAcct?.owner.equals(DUEL_PROGRAM_ID)) break;
  await sleep(1000);
}
if (!baseAcct?.owner.equals(DUEL_PROGRAM_ID)) throw new Error('account did not return to the program');
const final = decodeGame(baseAcct.data);
log('undelegated; base-layer state:', { status: final.status, rounds: final.roundsPlayed, bankrolls: final.bankrolls.map(String) });

// ---- 4b. settle: pay everyone from the vault ----
const vaultBefore = BigInt(await BASE.getBalance(vaultPda(gameId)));
const keeper = Keypair.generate(); // pays the fee, so the payees' balance changes are exact
await send(BASE, [SystemProgram.transfer({ fromPubkey: dealer.publicKey, toPubkey: keeper.publicKey, lamports: 2_000_000 })], [dealer], 'fund keeper');
const before = await Promise.all([p0, p1, dealer].map((k) => BASE.getBalance(k.publicKey, 'confirmed')));
await send(BASE, [settleIx(keeper.publicKey, gameId, final)], [keeper], 'settle');
const after = await Promise.all([p0, p1, dealer].map((k) => BASE.getBalance(k.publicKey, 'confirmed')));
const paid = after.map((a, i) => BigInt(a - before[i]!));
const want = [final.bankrolls[0]! * RATE, final.bankrolls[1]! * RATE];
const vaultAfter = BigInt(await BASE.getBalance(vaultPda(gameId)));
log('settled:', { vaultBefore: String(vaultBefore), paid: paid.map(String), vaultAfter: String(vaultAfter) });
const escrowOk = paid[0] === want[0] && paid[1] === want[1] && paid.reduce((x, y) => x + y, 0n) === vaultBefore && vaultAfter === 0n
  && vaultBefore === 2000n * RATE + HOUSE;
log(escrowOk ? 'PASS: payouts match final bankrolls, vault drained, money conserved' : 'FAIL: escrow accounting');

// ---- 5. conformance: replay the same decks + actions in the TypeScript engine ----
let bank = [1000n, 1000n];
record.slice(0, final.roundsPlayed).forEach((r, round) => {
  let s = startRound({ players: [0, 1].map((i) => ({ id: `p${i}`, bet: Number(r.bets[i]), chips: Number(bank[i]! - r.bets[i]!) })), deck: fair.deckFor(round) });
  for (const [pi, t] of r.actions) s = applyAction(s, { playerId: `p${pi}`, type: t });
  bank = s.result!.players.map((p) => BigInt(p.finalChips));
});
const same = bank[0] === final.bankrolls[0] && bank[1] === final.bankrolls[1];
log(same ? 'PASS: on-chain result equals the TypeScript engine replay' : `FAIL: engine ${bank} vs chain ${final.bankrolls}`);
process.exit(same && escrowOk ? 0 : 1);
