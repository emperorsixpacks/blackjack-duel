import { randomInt } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Card } from '../cards.js';
import type { ActionType } from '../round.js';
import { Dealer } from '../dealer/dealer.js';
import { describeTransition } from '../dealer/events.js';
import { groqFromEnv, type ChatFn } from '../dealer/groq.js';
import { interpret } from '../dealer/intent.js';
import { FairSession } from '../fair/session.js';
import { MockVrf } from '../fair/mock-vrf.js';
import type { RandomnessSource } from '../fair/session.js';
import { cryptoDeck } from './crypto-random.js';
import type { ClientMessage, ServerMessage, TableView } from './protocol.js';
import { Table, TableError, type TableOptions } from './table.js';

export interface ServerOptions {
  port?: number;
  /** Attach to an existing HTTP server (one port for the whole app) instead of listening on `port`. */
  server?: HttpServer;
  newDeck?: () => readonly Card[];
  /** Source of VRF randomness for provably fair decks. Defaults to the DEV-ONLY MockVrf; `null` disables fairness and uses `newDeck`. */
  randomness?: RandomnessSource | null;
  /** LLM for the dealer. Defaults to Groq via GROQ_API_KEY; null disables it (canned lines only). */
  chat?: ChatFn | null;
  table?: Pick<TableOptions, 'match' | 'betMs' | 'turnMs' | 'abandonMs'>;
}

const ACTIONS: ActionType[] = ['hit', 'stand', 'double', 'split'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function parse(raw: string): ClientMessage | null {
  let m: any;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== 'object') return null;
  const str = (v: unknown) => typeof v === 'string';
  switch (m.t) {
    case 'create': return str(m.name) ? m : null;
    case 'join': return str(m.name) && str(m.code) ? m : null;
    case 'reconnect': return str(m.code) && str(m.token) ? m : null;
    case 'bet': return typeof m.amount === 'number' ? m : null;
    case 'transcript': return m;
    case 'say': return str(m.text) ? m : null;
    case 'action': return ACTIONS.includes(m.action) ? m : null;
    default: return null;
  }
}

export async function startServer(opts: ServerOptions = {}) {
  const newDeck = opts.newDeck ?? cryptoDeck;
  const randomness = opts.randomness === undefined ? new MockVrf() : opts.randomness;
  const chat = opts.chat === undefined ? groqFromEnv() : opts.chat;
  const tables = new Map<string, Table>();
  const wss = opts.server ? new WebSocketServer({ server: opts.server }) : new WebSocketServer({ port: opts.port ?? 8080 });
  if (!opts.server) await new Promise<void>((resolve) => wss.once('listening', resolve));

  const newCode = () => {
    for (;;) {
      const code = Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
      if (!tables.has(code)) return code;
    }
  };

  wss.on('connection', (ws: WebSocket) => {
    const out = (m: ServerMessage) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
    const send = (view: TableView) => out({ t: 'state', view });
    let bound: { table: Table; playerId: string } | null = null;

    ws.on('message', (data) => {
      const msg = parse(data.toString());
      if (!msg) return out({ t: 'error', message: 'Malformed message' });
      try {
        if (msg.t === 'create' || msg.t === 'join' || msg.t === 'reconnect') {
          if (bound) throw new TableError('Already at a table');
          if (msg.t === 'create') {
            const dealer = new Dealer(chat);
            let prev: TableView | null = null;
            const fair = randomness ? new FairSession(crypto.randomUUID(), randomness) : undefined;
            fair?.whenReady().catch(() => {}); // request randomness while waiting for the opponent; Table handles failure
            const table: Table = new Table({
              code: newCode(), newDeck, fair, ...opts.table,
              onView: (view) => {
                const events = describeTransition(prev, view);
                prev = view;
                if (events.length) void dealer.speak(events).then((line) => line && table.say(line));
              },
            });
            tables.set(table.code, table);
            const { playerId, token } = table.join(msg.name, send);
            bound = { table, playerId };
            out({ t: 'joined', code: table.code, playerId, token });
          } else {
            const table = tables.get(msg.code.toUpperCase());
            if (!table) throw new TableError('No such table');
            if (msg.t === 'join') {
              const { playerId, token } = table.join(msg.name, send);
              bound = { table, playerId };
              out({ t: 'joined', code: table.code, playerId, token });
            } else {
              const playerId = table.attach(msg.token, send);
              if (!playerId) throw new TableError('Invalid token');
              bound = { table, playerId };
              out({ t: 'joined', code: table.code, playerId, token: msg.token });
            }
          }
          return;
        }
        if (!bound) throw new TableError('Join a table first');
        if (msg.t === 'transcript') out({ t: 'transcript', transcript: bound.table.transcript() });
        else if (msg.t === 'say') {
          const view = bound.table.view(bound.playerId);
          void interpret(msg.text, view, chat).then((r) => out({ t: 'suggestion', ...r }));
        } else if (msg.t === 'bet') bound.table.placeBet(bound.playerId, msg.amount);
        else bound.table.act(bound.playerId, msg.action);
      } catch (e) {
        if (!(e instanceof TableError) && !(e instanceof Error)) throw e;
        out({ t: 'error', message: e.message });
      }
    });

    // Keep proxies (Render closes idle connections) from dropping quiet sockets, and drop dead ones.
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const ping = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 25_000);
    ws.on('close', () => { clearInterval(ping); bound?.table.detach(bound.playerId, send); });
  });

  const port = opts.server ? 0 : (wss.address() as { port: number }).port;
  return {
    port,
    close: () => new Promise<void>((resolve) => {
      for (const c of wss.clients) c.terminate();
      wss.close(() => resolve());
    }),
  };
}
