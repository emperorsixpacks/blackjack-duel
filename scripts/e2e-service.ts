// Same as e2e-bot, but the dealer is the HTTP service (scripts/dealer-service.ts): it funds the house and runs the bot.
//   (start the service first)  SOLANA_KEYPAIR=... SERVICE=http://localhost:8787 npx tsx scripts/e2e-service.ts
import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import {
  actIx, createGameIx, decodeGame, delegateGameIx, gamePda, joinGameIx, placeBetIx, sendTx, STAGE,
  STATUS, vaultPda,
} from '../src/chain/index.js';
const SERVICE = process.env.SERVICE ?? 'http://localhost:8787';
const post = async (path: string, body: object) => { const r = await fetch(SERVICE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(`${path}: ${await r.text()}`); };
const info = await (await fetch(SERVICE + '/info')).json() as { dealer: string };

const BASE = new Connection('https://api.devnet.solana.com', 'confirmed');
const ER_URL = process.env.ER_URL ?? 'https://devnet.magicblock.app';
const ER = new Connection(ER_URL, { commitment: 'confirmed', wsEndpoint: ER_URL.replace('https', 'wss') });
const dealer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME!), 'utf8'))));
const players = [Keypair.generate(), Keypair.generate()];
const gameId = BigInt(Date.now());
const RATE = 1000n, HOUSE = 2_000_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s]`, ...a);

await sendTx(BASE, [SystemProgram.transfer({ fromPubkey: dealer.publicKey, toPubkey: players[0]!.publicKey, lamports: 30_000_000 }),
  SystemProgram.transfer({ fromPubkey: dealer.publicKey, toPubkey: players[1]!.publicKey, lamports: 5_000_000 })], dealer);
await sendTx(BASE, [createGameIx({ creator: players[0]!.publicKey, gameId, dealer: new PublicKey(info.dealer), bankroll: 1000n, minBet: 10n, maxBet: 100n, maxRounds: 3, lamportsPerChip: RATE, houseStake: HOUSE })], players[0]!);
await post('/fund', { gameId: gameId.toString() });
await sendTx(BASE, [joinGameIx(players[1]!.publicKey, gameId)], players[1]!);
const identity = (await (await fetch(ER_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}' })).json() as any).result.identity;
await sendTx(BASE, [delegateGameIx(dealer.publicKey, gameId, new PublicKey(identity))], dealer);
await post('/start', { gameId: gameId.toString() });
log('delegated; the service is running the dealer');

let settledFlag = false;
const bot = (async () => { for (;;) { await sleep(1500); const st = await (await fetch(`${SERVICE}/status/${gameId}`)).json() as any; if (st.run?.status === 'error') throw new Error(st.run.message); if (st.run?.status === 'done') return st; } })().then((x) => { settledFlag = true; return x; });

// Players: bet when it is time, stand on 17+, otherwise hit. They only ever sign their own bets and actions.
(async () => {
  while (!settledFlag) {
    const a = await ER.getAccountInfo(gamePda(gameId), 'confirmed').catch(() => null);
    if (!a) { await sleep(400); continue; }
    const g = decodeGame(a.data);
    try {
      if (g.status === STATUS.betting) {
        for (const [i, p] of players.entries()) if (!g.betPlaced[i]) await sendTx(ER, [placeBetIx(p.publicKey, gameId, 10n + BigInt(i) * 10n)], p);
      } else if (g.status === STATUS.inRound && g.round.stage === STAGE.awaitAction) {
        const pi = g.round.turnPlayer;
        const hand = g.round.players[pi]!.hands.find((h) => h.status === 0)!;
        let s = 0, aces = 0;
        for (const c of hand.cards) { const r = c % 13; if (r === 0) { aces++; s += 1; } else s += r >= 9 ? 10 : r + 1; }
        const total = aces && s + 10 <= 21 ? s + 10 : s;
        await sendTx(ER, [actIx(players[pi]!.publicKey, gameId, total < 17 ? 'hit' : 'stand')], players[pi]!);
      }
    } catch (e) { log('player tx retry:', (e as Error).message.slice(0, 80)); }
    await sleep(400);
  }
})();

const st = await bot;
const vault = await BASE.getBalance(vaultPda(gameId));
const after = decodeGame((await BASE.getAccountInfo(gamePda(gameId), 'confirmed'))!.data);
log('final', { status: after.status, bankrolls: after.bankrolls.map(String), vault, secretRevealed: !!st.fairness?.reveal });
const ok = after.status === STATUS.settled && vault === 0 && after.roundsPlayed === 3 && !!st.fairness?.reveal;
log(ok ? 'PASS: service funded, ran and settled the match; fairness secret revealed' : 'FAIL');
process.exit(ok ? 0 : 1);
