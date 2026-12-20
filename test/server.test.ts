import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startServer } from '../src/server/index.js';
import type { ClientMessage, ServerMessage, TableView } from '../src/server/index.js';

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => { server = await startServer({ port: 0, chat: null, table: { match: { maxRounds: 3 } } }); });
afterAll(() => server.close());

class Client {
  ws: WebSocket;
  view: TableView | null = null;
  errors: string[] = [];
  token = '';
  code = '';
  private waiters: (() => void)[] = [];
  constructor(autoplay = true) {
    this.ws = new WebSocket(`ws://localhost:${server.port}`);
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as ServerMessage;
      if (m.t === 'joined') { this.token = m.token; this.code = m.code; }
      if (m.t === 'error') this.errors.push(m.message);
      if (m.t === 'state') {
        this.view = m.view;
        if (autoplay) this.react();
        this.waiters.splice(0).forEach((w) => w());
      }
    });
  }
  ready = () => new Promise<void>((r) => this.ws.once('open', () => r()));
  send = (m: ClientMessage) => this.ws.send(JSON.stringify(m));
  until = async (pred: (v: TableView) => boolean) => {
    while (!this.view || !pred(this.view)) await new Promise<void>((r) => this.waiters.push(r));
    return this.view;
  };
  private react() {
    const v = this.view!;
    const me = v.players.find((p) => p.id === v.you)!;
    if (v.phase === 'betting' && !me.hasBet) this.send({ t: 'bet', amount: 10 });
    else if (v.phase === 'playing' && v.legalActions.length) this.send({ t: 'action', action: 'stand' });
  }
}

describe('websocket duel', () => {
  it('two clients create, join, and finish a match', async () => {
    const a = new Client(); const b = new Client();
    await Promise.all([a.ready(), b.ready()]);
    a.send({ t: 'create', name: 'Ann' });
    await a.until((v) => v.phase === 'waiting');
    b.send({ t: 'join', code: a.code.toLowerCase(), name: 'Bob' });
    const [va, vb] = await Promise.all([a.until((v) => v.phase === 'finished'), b.until((v) => v.phase === 'finished')]);
    expect(va.roundsPlayed).toBe(3);
    expect(va.outcome).toEqual(vb.outcome);
    expect(va.you).toBe('p1');
    expect(vb.you).toBe('p2');
    a.ws.close(); b.ws.close();
  });

  it('reconnects with a token and rejects bad input', async () => {
    const a = new Client(false); const b = new Client(false);
    await Promise.all([a.ready(), b.ready()]);
    a.send({ t: 'create', name: 'Ann' });
    await a.until((v) => v.phase === 'waiting');
    b.send({ t: 'join', code: a.code, name: 'Bob' });
    await a.until((v) => v.phase === 'betting');

    b.send({ t: 'bet', amount: 1 });
    a.ws.send('not json');
    a.send({ t: 'action', action: 'hit' });
    await new Promise((r) => setTimeout(r, 100));
    expect(b.errors[0]).toMatch(/Bet must be/);
    expect(a.errors).toEqual(['Malformed message', 'No hand in progress']);

    a.ws.close();
    await b.until((v) => !v.players[0]!.connected);
    const a2 = new Client(false);
    await a2.ready();
    a2.send({ t: 'reconnect', code: a.code, token: a.token });
    const v = await a2.until((v) => v.you === 'p1');
    expect(v.phase).toBe('betting');
    a2.send({ t: 'reconnect', code: a.code, token: 'nope' });
    await new Promise((r) => setTimeout(r, 100));
    expect(a2.errors).toEqual(['Already at a table']);
    a2.ws.close(); b.ws.close();
  });

  it('dealer talks (canned) and turns free text into a suggestion without acting', async () => {
    const a = new Client(false); const b = new Client(false);
    await Promise.all([a.ready(), b.ready()]);
    a.send({ t: 'create', name: 'Ann' });
    await a.until((v) => v.phase === 'waiting');
    b.send({ t: 'join', code: a.code, name: 'Bob' });
    const v = await a.until((x) => x.dealerLine !== null);
    expect(v.dealerLine!.text).toMatch(/Welcome/);
    const suggestions: string[] = [];
    a.ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.t === 'suggestion') suggestions.push(JSON.stringify(m.intent)); });
    a.send({ t: 'say', text: 'bet 20 please' });
    await new Promise((r) => setTimeout(r, 100));
    expect(suggestions).toEqual(['{"kind":"bet","amount":20}']);
    expect(a.view!.players[0]!.hasBet).toBe(false); // suggestion only
    a.ws.close(); b.ws.close();
  });

  it('refuses unknown tables', async () => {
    const c = new Client(false);
    await c.ready();
    c.send({ t: 'join', code: 'ZZZZ', name: 'X' });
    await new Promise((r) => setTimeout(r, 100));
    expect(c.errors).toEqual(['No such table']);
    c.ws.close();
  });
});

describe('fairness over the wire', () => {
  it('serves a verifiable transcript after the match', async () => {
    const { verifyTranscript } = await import('../src/index.js');
    const a = new Client(); const b = new Client();
    await Promise.all([a.ready(), b.ready()]);
    a.send({ t: 'create', name: 'Ann' });
    await a.until((v) => v.phase === 'waiting' || v.phase === 'preparing');
    expect(a.view!.fairness!.commitment).toMatch(/^[0-9a-f]{64}$/);
    b.send({ t: 'join', code: a.code, name: 'Bob' });
    await a.until((v) => v.phase === 'finished');
    const got = new Promise<any>((r) => a.ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.t === 'transcript') r(m.transcript); }));
    a.send({ t: 'transcript' });
    const tr = await got;
    expect(tr.commitment).toBe(a.view!.fairness!.commitment);
    expect(verifyTranscript(tr).ok).toBe(true);
    a.ws.close(); b.ws.close();
  });
});
