// Players play on the rollup while the dealer bot runs on its own, then the bot ends and settles the game.
//   With SESSION=1 the players play with unfunded throwaway keys they authorised via set_session (no wallet popups).
//   PRIVATE DEAL: the dealer holds no deck. The program derives cards from a VRF seed that is private inside the TEE.
//   (default ER_URL is the TEE validator.)  TEE spike: ER_URL=https://devnet-tee.magicblock.app (every ER call then carries a per-key auth token).
//   BJ_VRF_PROGRAM_ID=... SOLANA_KEYPAIR=~/.config/solana/bj-devnet.json npx tsx scripts/e2e-bot.ts
import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import {
  actIx, createGameIx, dealPda, initDealIx, lastRoundMatchesSeed, readRevealedSeed, startPrivateDeal, decodeGame, setSessionIx, delegateGameIx, fundHouseIx, gamePda, joinGameIx, OnChainVrf, placeBetIx, runDealerBot, sendTx, STAGE,
  STATUS, vaultPda, web3Client,
} from '../src/chain/index.js';
import nacl from 'tweetnacl';
import { getAuthToken } from '@magicblock-labs/ephemeral-rollups-sdk';

const BASE = new Connection('https://api.devnet.solana.com', 'confirmed');
const ER_URL = process.env.ER_URL ?? 'https://devnet-tee.magicblock.app';
const authed = async (kp: Keypair) => {
  if (!ER_URL.includes('tee')) return new Connection(ER_URL, { commitment: 'confirmed', wsEndpoint: ER_URL.replace('https', 'wss') });
  const { token } = await getAuthToken(ER_URL, kp.publicKey, async (m) => nacl.sign.detached(m, kp.secretKey));
  return new Connection(`${ER_URL}?token=${token}`, { commitment: 'confirmed' });
};
const dealer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME!), 'utf8'))));
const players = [Keypair.generate(), Keypair.generate()];
const ER = await authed(dealer);
const gameId = BigInt(Date.now());
const RATE = 1000n, HOUSE = 2_000_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);

await sendTx(BASE, [SystemProgram.transfer({ fromPubkey: dealer.publicKey, toPubkey: players[0]!.publicKey, lamports: 30_000_000 }),
  SystemProgram.transfer({ fromPubkey: dealer.publicKey, toPubkey: players[1]!.publicKey, lamports: 5_000_000 })], dealer);
await sendTx(BASE, [createGameIx({ creator: players[0]!.publicKey, gameId, dealer: dealer.publicKey, bankroll: 1000n, minBet: 10n, maxBet: 100n, maxRounds: 3, lamportsPerChip: RATE, houseStake: HOUSE, privateDeal: true }), initDealIx(players[0]!.publicKey, gameId)], players[0]!);
await sendTx(BASE, [fundHouseIx(dealer.publicKey, gameId)], dealer);
await sendTx(BASE, [joinGameIx(players[1]!.publicKey, gameId)], players[1]!);
// Optional: authorise unfunded throwaway keys that play instead of the wallets (same tx as nothing else, base layer).
const useSession = process.env.SESSION === '1';
const actors = useSession ? players.map(() => Keypair.generate()) : players;
const actorConns = await Promise.all(actors.map(authed));
if (useSession) for (const [i, p] of players.entries()) await sendTx(BASE, [setSessionIx(p.publicKey, gameId, actors[i]!.publicKey)], p);
const identity = (await (await fetch(ER_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}' })).json() as any).result.identity;
await sendTx(BASE, [delegateGameIx(dealer.publicKey, gameId, new PublicKey(identity))], dealer);
const dealerEr = ER;
await startPrivateDeal({ base: BASE, er: dealerEr, payer: dealer, gameId, validator: new PublicKey(identity) });
log('seed account delegated, made private, VRF requested');
// Nobody may read the seed while the game runs: not the dealer, not a player.
let leaked = 0;
for (const c of [dealerEr, ...(await Promise.all(actors.map(authed)))]) {
  const a = await c.getAccountInfo(dealPda(gameId), 'confirmed').catch(() => null);
  if (a && a.data.subarray(8, 40).some((b) => b !== 0)) leaked++;
}
log('seed readable by dealer or players:', leaked > 0 ? 'YES (leak)' : 'no');

const stop = new AbortController();
const bot = runDealerBot({ base: BASE, er: ER, dealer, gameId, signal: stop.signal, onEvent: (e) => log('bot:', e) });
let settledFlag = false;
let holeLeaks = 0, holeChecks = 0; // the hole card must not be in the account while players act (unless the up-card forced a peek) void bot.then(() => (settledFlag = true));

// Players: bet when it is time, stand on 17+, otherwise hit. They only ever sign their own bets and actions.
(async () => {
  while (!settledFlag) {
    const a = await ER.getAccountInfo(gamePda(gameId), 'confirmed').catch(() => null);
    if (!a) { await sleep(400); continue; }
    const g = decodeGame(a.data);
    try {
      if (g.status === STATUS.betting) {
        for (const i of [0, 1]) if (!g.betPlaced[i]) await sendTx(actorConns[i]!, [placeBetIx(actors[i]!.publicKey, gameId, 10n + BigInt(i) * 10n)], actors[i]!);
      } else if (g.status === STATUS.inRound && g.round.stage === STAGE.awaitAction) {
        const up = g.round.dealerCards[0]! % 13;
        if (up < 9 && up !== 0) { holeChecks++; if (g.round.dealerCards.length !== 1) holeLeaks++; }
        const pi = g.round.turnPlayer;
        const hand = g.round.players[pi]!.hands.find((h) => h.status === 0)!;
        let s = 0, aces = 0;
        for (const c of hand.cards) { const r = c % 13; if (r === 0) { aces++; s += 1; } else s += r >= 9 ? 10 : r + 1; }
        const total = aces && s + 10 <= 21 ? s + 10 : s;
        await sendTx(actorConns[pi]!, [actIx(actors[pi]!.publicKey, gameId, total < 17 ? 'hit' : 'stand')], actors[pi]!);
      }
    } catch (e) { log('player tx retry:', (e as Error).message.slice(0, 80)); }
    await sleep(400);
  }
})();

const final = await bot;
const vault = await BASE.getBalance(vaultPda(gameId));
log('final', { status: final.status, bankrolls: final.bankrolls.map(String), vault });
const after = decodeGame((await BASE.getAccountInfo(gamePda(gameId), 'confirmed'))!.data);
log({ holeChecks, holeLeaks });
// Audit: the seed is public now. The last round's cards must be exactly the deck positions it derives.
const seed = await readRevealedSeed(BASE, gameId);
let audit = false;
if (seed) {
  audit = lastRoundMatchesSeed(after, seed);
  log('seed revealed after the game; last round matches the derived deck:', audit);
} else log('seed not revealed');
const ok = leaked === 0 && audit && holeLeaks === 0 && after.status === STATUS.settled && vault === 0 && final.roundsPlayed === 3;
log(ok ? 'PASS: private-deal match played to the end; seed hidden during play, revealed and verified afterwards' : 'FAIL');
process.exit(ok ? 0 : 1);
