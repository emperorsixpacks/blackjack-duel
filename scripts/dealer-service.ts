// HTTP dealer service for on-chain games. Players create/join/delegate with their own wallets; this service
// (the game's dealer key) funds the house stake and runs the dealer bot. It never touches bets or actions.
//   BJ_VRF_PROGRAM_ID=... SOLANA_KEYPAIR=~/.config/solana/bj-devnet.json PORT=8787 npx tsx scripts/dealer-service.ts
//   GET  /info                -> { dealer, program, er }
//   POST /fund  {gameId}      -> funds the house stake (game must be waiting, dealer = this key, stake <= cap)
//   POST /start {gameId}      -> once delegated: runs the bot (VRF -> commit/reveal -> end -> settle)
//   GET  /status/:gameId      -> { state, fairness, transcript? }
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import {
  decodeGame, DUEL_PROGRAM_ID, fundHouseIx, gamePda, OnChainVrf, runDealerBot, sendTx, STATUS, web3Client,
} from '../src/chain/index.js';
import { FairSession } from '../src/index.js';

const BASE = new Connection(process.env.BASE_URL ?? 'https://api.devnet.solana.com', 'confirmed');
const ER_URL = process.env.ER_URL ?? 'https://devnet.magicblock.app';
const ER = new Connection(ER_URL, { commitment: 'confirmed', wsEndpoint: ER_URL.replace('https', 'wss') });
const dealer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEYPAIR!.replace(/^~/, process.env.HOME!), 'utf8'))));
const vrfProgram = new PublicKey(process.env.BJ_VRF_PROGRAM_ID!);
const MAX_HOUSE_LAMPORTS = BigInt(process.env.MAX_HOUSE_LAMPORTS ?? 50_000_000); // 0.05 SOL per game
const MAX_GAMES = Number(process.env.MAX_GAMES ?? 10);

type Run = { status: 'running' | 'done' | 'error'; fair: FairSession; message?: string };
const runs = new Map<string, Run>();
const json = (res: import('node:http').ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' });
  res.end(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
};
const readBody = (req: import('node:http').IncomingMessage) => new Promise<any>((ok) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch { ok({}); } }); });
const loadGame = async (conn: Connection, id: bigint) => { const a = await conn.getAccountInfo(gamePda(id), 'confirmed'); return a ? decodeGame(a.data) : null; };

createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') return json(res, 204, {});
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'GET' && url.pathname === '/info') return json(res, 200, { dealer: dealer.publicKey.toBase58(), program: DUEL_PROGRAM_ID.toBase58(), er: ER_URL, maxHouseLamports: MAX_HOUSE_LAMPORTS });
    if (req.method === 'GET' && url.pathname.startsWith('/status/')) {
      const id = BigInt(url.pathname.slice(8));
      const run = runs.get(String(id));
      const g = (await loadGame(ER, id)) ?? (await loadGame(BASE, id));
      return json(res, 200, { run: run && { status: run.status, message: run.message }, game: g, fairness: run?.fair.public() ?? null });
    }
    if (req.method === 'POST' && url.pathname === '/fund') {
      const id = BigInt((await readBody(req)).gameId);
      const g = await loadGame(BASE, id);
      if (!g || g.status !== STATUS.waiting || g.houseFunded) return json(res, 409, { error: 'game is not waiting for the house' });
      if (!g.dealer.equals(dealer.publicKey)) return json(res, 403, { error: 'this service is not that game\'s dealer' });
      if (g.houseStake > MAX_HOUSE_LAMPORTS) return json(res, 403, { error: `house stake above the cap of ${MAX_HOUSE_LAMPORTS} lamports` });
      if (runs.size >= MAX_GAMES) return json(res, 429, { error: 'too many games' });
      await sendTx(BASE, [fundHouseIx(dealer.publicKey, id)], dealer);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/start') {
      const id = BigInt((await readBody(req)).gameId);
      if (runs.has(String(id))) return json(res, 409, { error: 'already running' });
      const g = (await loadGame(ER, id));
      if (!g || !g.dealer.equals(dealer.publicKey)) return json(res, 409, { error: 'game is not delegated to the rollup yet' });
      if (runs.size >= MAX_GAMES) return json(res, 429, { error: 'too many games' });
      const fair = new FairSession(`chain-${id}`, new OnChainVrf({ client: web3Client(BASE, dealer), programId: vrfProgram, payer: dealer.publicKey, timeoutMs: 60_000 }));
      const run: Run = { status: 'running', fair };
      runs.set(String(id), run);
      // The deck must exist before the bot's first commit; the bot starts once randomness has arrived.
      void fair.whenReady().then(() => runDealerBot({ base: BASE, er: ER, dealer, gameId: id, fair, onEvent: (e) => console.log(id, e) }))
        .then(() => { run.status = 'done'; fair.finish?.(); }, (e) => { run.status = 'error'; run.message = String(e.message ?? e); console.error(id, e); });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) { json(res, 500, { error: String((e as Error).message) }); }
}).listen(Number(process.env.PORT ?? 8787), () => console.log(`dealer service for ${dealer.publicKey.toBase58()} on :${process.env.PORT ?? 8787}`));
