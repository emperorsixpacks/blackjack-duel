import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import type { ChatFn } from '../dealer/groq.js';
import { FairSession } from '../fair/session.js';
import { runDealerBot, sendTx } from './dealer-bot.js';
import { startPrivateDeal } from './private-deal.js';
import { MemoryStore, type RunStore } from './store.js';
import { teeConnection, TEE_URL } from './tee.js';
import { decodeGame, DUEL_PROGRAM_ID, fundHouseIx, gamePda, settleIx, STATUS, type GameState } from './duel.js';
import { OnChainVrf, web3Client } from './onchain-vrf.js';
import { GameWatcher } from './watcher.js';

export interface ChainServiceOptions {
  dealer: Keypair;
  vrfProgram: PublicKey;
  chat: ChatFn | null;
  port?: number;
  baseUrl?: string;
  /** Rollup endpoint. Default: the MagicBlock TEE validator, where games deal from a private seed. */
  erUrl?: string;
  /** Largest house stake (lamports) the service will put up for one game. */
  maxHouseLamports?: bigint;
  maxGames?: number;
  /** Attach to an existing HTTP server (shared port) instead of listening on `port`. */
  server?: Server;
  /** Remembers running games so a restart resumes their dealer bots. Default: in memory (lost on restart). */
  store?: RunStore;
  /** Requests per hour one client IP may make to /fund and /start. Default 6. */
  perIpPerHour?: number;
}

interface Run { status: 'running' | 'done' | 'error'; fair: FairSession | null; watcher: GameWatcher; message?: string }

/**
 * HTTP side of on-chain play. Players create/join/delegate with their own wallets; this service is the game's
 * dealer key: it funds the house stake, runs the dealer bot, and hosts the AI dealer (read-only commentary and
 * suggestions). Endpoints: GET /info, POST /fund, POST /start, GET /status/:id, POST /say.
 */
export function startChainService(o: ChainServiceOptions): Promise<{ port: number; server: Server; close: () => void }> {
  const BASE = new Connection(o.baseUrl ?? 'https://api.devnet.solana.com', 'confirmed');
  const erUrl = o.erUrl ?? TEE_URL;
  const isTee = erUrl.includes('tee');
  let erConn: Connection | null = null;
  let erConnAt = 0;
  const TOKEN_REFRESH_MS = 7 * 24 * 3600 * 1000; // TEE tokens last 30 days; renew well before that
  /** The dealer's own authenticated connection (TEE) or the plain public one. Games already running keep the one they started with. */
  const er = async () => {
    if (!erConn || (isTee && Date.now() - erConnAt > TOKEN_REFRESH_MS)) {
      erConn = isTee ? await teeConnection(erUrl, o.dealer) : new Connection(erUrl, { commitment: 'confirmed', wsEndpoint: erUrl.replace('https', 'wss') });
      erConnAt = Date.now();
    }
    return erConn;
  };
  // Cheap abuse guard: the dealer wallet pays for every game it funds and starts.
  const hits = new Map<string, number[]>();
  const limited = (req: IncomingMessage, per = o.perIpPerHour ?? 6): boolean => {
    const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '?').split(',')[0]!.trim();
    const now = Date.now();
    const recent = (hits.get(ip) ?? []).filter((t) => now - t < 3600_000);
    if (recent.length >= per) { hits.set(ip, recent); return true; }
    recent.push(now); hits.set(ip, recent);
    return false;
  };
  const maxHouse = o.maxHouseLamports ?? 50_000_000n;
  const maxGames = o.maxGames ?? 10;
  const runs = new Map<string, Run>();

  const load = async (conn: Connection, id: bigint) => { const a = await conn.getAccountInfo(gamePda(id), 'confirmed'); return a ? decodeGame(a.data) : null; };
  /** The base layer owns the account unless it is delegated; then the rollup has the live copy. */
  const live = async (id: bigint): Promise<GameState | null> => {
    const b = await BASE.getAccountInfo(gamePda(id), 'confirmed');
    if (!b) return null;
    if (b.owner.equals(DUEL_PROGRAM_ID)) return decodeGame(b.data);
    return load(await er(), id);
  };
  /** ALLOWED_ORIGIN may list several origins, comma separated; echo the caller's if it is one of them. */
  const allowOrigin = (origin?: string) => {
    const list = (process.env.ALLOWED_ORIGIN ?? '*').split(',').map((x) => x.trim()).filter(Boolean);
    if (list.includes('*')) return '*';
    return origin && list.includes(origin) ? origin : list[0]!;
  };
  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': allowOrigin(res.req.headers.origin), 'access-control-allow-headers': 'content-type', vary: 'origin' });
    res.end(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  };
  const body = (req: IncomingMessage) => new Promise<any>((ok) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch { ok({}); } }); });

  const store = o.store ?? new MemoryStore();
  const save = (id: bigint, run: Run, setupDone: boolean) =>
    store.put({ gameId: String(id), status: run.status, setupDone, message: run.message ?? null }).catch((e) => console.error('store:', e));

  /** Start (or, after a restart, resume) the dealer bot for one delegated game. */
  async function beginRun(id: bigint, g: GameState, resume: boolean, setupDone = false) {
    const ER = await er();
    const fair = g.privateDeal ? null : new FairSession(`chain-${id}`, new OnChainVrf({ client: web3Client(BASE, o.dealer), programId: o.vrfProgram, payer: o.dealer.publicKey, timeoutMs: 60_000 }));
    const watcher = new GameWatcher(o.chat, () => live(id));
    const run: Run = { status: 'running', fair, watcher };
    runs.set(String(id), run);
    await save(id, run, setupDone);
    const timer = setInterval(() => { watcher.tick().catch(() => {}); }, 1500);
    const setup = fair ? fair.whenReady() : (async () => {
      if (resume && setupDone) return; // the seed account is already private and requested
      // private deal: seed account delegated, made private, then the VRF seed requested. The service never sees the seed.
      const ident = (await (await fetch(erUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}' })).json() as { result: { identity: string } }).result.identity;
      await startPrivateDeal({ base: BASE, er: ER, payer: o.dealer, gameId: id, validator: new PublicKey(ident) });
      await save(id, run, true);
    })();
    void setup
      .then(async () => {
        // A run that was already past the rollup (committed, awaiting payout) only needs settling.
        const b = await BASE.getAccountInfo(gamePda(id), 'confirmed');
        if (b?.owner.equals(DUEL_PROGRAM_ID)) {
          const bg = decodeGame(b.data);
          if (bg.status === STATUS.finished) await sendTx(BASE, [settleIx(o.dealer.publicKey, id, bg)], o.dealer);
          return;
        }
        await runDealerBot({ base: BASE, er: ER, dealer: o.dealer, gameId: id, fair: fair ?? undefined, onEvent: (e) => console.log(id, e) });
      })
      .then(() => { run.status = 'done'; fair?.finish(); return watcher.tick(); })
      .catch((e) => { run.status = 'error'; run.message = String(e.message ?? e); console.error(id, e); })
      .finally(() => { clearInterval(timer); void save(id, run, true); });
  }

  /** After a restart: pick up every game that was still running. Games with a committed-deck secret (non-private) are lost with the process. */
  async function resumeAll() {
    for (const r of await store.running()) {
      const id = BigInt(r.gameId);
      try {
        const base = await load(BASE, id);
        const ERc = await er();
        const g = base && base.status >= STATUS.finished ? base : await load(ERc, id);
        if (!g) { await store.put({ ...r, status: 'error', message: 'game account not found' }); continue; }
        if (!g.privateDeal) { await store.put({ ...r, status: 'error', message: 'cannot resume a committed-deck game after a restart' }); continue; }
        if (g.status === STATUS.settled) { await store.put({ ...r, status: 'done' }); continue; }
        console.log('resuming game', r.gameId);
        await beginRun(id, g, true, r.setupDone);
      } catch (e) { console.error('resume failed for', r.gameId, e); }
    }
  }

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (req.method === 'OPTIONS') return json(res, 204, {});
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/info') {
        return json(res, 200, { dealer: o.dealer.publicKey.toBase58(), program: DUEL_PROGRAM_ID.toBase58(), er: erUrl, privateDeal: isTee, maxHouseLamports: maxHouse });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/status/')) {
        const id = BigInt(url.pathname.slice(8));
        const run = runs.get(String(id));
        return json(res, 200, { run: run && { status: run.status, message: run.message }, game: await live(id), fairness: run ? (run.fair ? run.fair.public() : { mode: 'tee' }) : null, dealerLine: run?.watcher.line ?? null });
      }
      if (req.method === 'POST' && (url.pathname === '/fund' || url.pathname === '/start') && limited(req)) {
        return json(res, 429, { error: 'too many games from this address, try again later' });
      }
      if (req.method === 'POST' && url.pathname === '/fund') {
        const id = BigInt((await body(req)).gameId);
        const g = await load(BASE, id);
        if (!g || g.status !== STATUS.waiting || g.houseFunded) return json(res, 409, { error: 'game is not waiting for the house' });
        if (!g.dealer.equals(o.dealer.publicKey)) return json(res, 403, { error: "this service is not that game's dealer" });
        if (g.houseStake > maxHouse) return json(res, 403, { error: `house stake above the cap of ${maxHouse} lamports` });
        if (runs.size >= maxGames) return json(res, 429, { error: 'too many games' });
        await sendTx(BASE, [fundHouseIx(o.dealer.publicKey, id)], o.dealer);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/start') {
        const id = BigInt((await body(req)).gameId);
        if (runs.has(String(id))) return json(res, 409, { error: 'already running' });
        const ER = await er();
        const g = await load(ER, id);
        if (!g || !g.dealer.equals(o.dealer.publicKey)) return json(res, 409, { error: 'game is not delegated to the rollup yet' });
        if (runs.size >= maxGames) return json(res, 429, { error: 'too many games' });
        await beginRun(id, g, false);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/say') {
        const b = await body(req);
        const run = runs.get(String(BigInt(b.gameId)));
        if (!run) return json(res, 404, { error: 'unknown game' });
        const g = run.watcher.last;
        const seat = g ? g.players.findIndex((p) => p.toBase58() === b.player) : -1;
        if (seat < 0) return json(res, 403, { error: 'not a player in this game' });
        return json(res, 200, await run.watcher.suggest(String(b.text ?? '').slice(0, 200), `p${seat}`, o.chat));
      }
      json(res, 404, { error: 'not found' });
    } catch (e) { json(res, 500, { error: String((e as Error).message) }); }
  };
  void resumeAll();
  if (o.server) {
    o.server.on('request', handler);
    return Promise.resolve({ port: (o.server.address() as { port: number } | null)?.port ?? 0, server: o.server, close: () => o.server!.off('request', handler) });
  }
  const server = createServer(handler);
  return new Promise((resolve) => server.listen(o.port ?? 8787, () => {
    resolve({ port: (server.address() as { port: number }).port, server, close: () => server.close() });
  }));
}
