// Usage: npm run client -- create <name> | join <CODE> <name> | reconnect <CODE> <token>   [ws://host:port]
import { createInterface } from 'node:readline';
import WebSocket from 'ws';
import { cardToString } from '../src/index.js';
import type { ClientMessage, ServerMessage, TableView } from '../src/server/index.js';

const [cmd, a, b, url] = process.argv.slice(2);
const ws = new WebSocket(url ?? process.env.URL ?? 'ws://localhost:8080');
const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
let lastLine = -1;

const cards = (cs: ({ rank: string; suit: string } | null)[]) =>
  cs.map((c) => (c ? cardToString(c as never) : '??')).join(' ') || '-';

function render(v: TableView) {
  console.clear();
  console.log(`Table ${v.code} · you are ${v.you} · ${v.phase} · round ${v.roundsPlayed}/${v.maxRounds}`);
  for (const p of v.players) {
    console.log(`  ${p.id} ${p.name}${p.connected ? '' : ' (away)'}  chips ${p.bankroll}${p.hasBet ? '  [bet in]' : ''}`);
  }
  if (v.round) {
    console.log(`\nDealer: ${cards(v.round.dealer)}`);
    for (const p of v.round.players) {
      for (const h of p.hands) console.log(`${p.id}: ${cards(h.cards)}  bet ${h.bet}  ${h.status}`);
    }
    if (v.round.result) {
      for (const p of v.round.result.players) console.log(`  ${p.id}: ${p.hands.map((h) => h.outcome).join(',')} (net ${p.net})`);
    }
  }
  if (v.dealerLine) console.log(`\n🎩 "${v.dealerLine.text}"`);
  if (v.outcome) console.log(`\nMATCH OVER (${v.outcome.reason}): winner ${v.outcome.winners.join(' & ')}`);
  else if (v.phase === 'betting') console.log(`\nbet <${v.minBet}-${v.maxBet}>`);
  else if (v.legalActions.length) console.log(`\nyour move: ${v.legalActions.join(' / ')}`);
  void lastLine;
}

ws.on('open', () => {
  if (cmd === 'create') send({ t: 'create', name: a ?? 'Player' });
  else if (cmd === 'join') send({ t: 'join', code: a!, name: b ?? 'Player' });
  else if (cmd === 'reconnect') send({ t: 'reconnect', code: a!, token: b! });
  else { console.log('usage: create <name> | join <CODE> <name> | reconnect <CODE> <token>'); process.exit(1); }
});
ws.on('message', (d) => {
  const m = JSON.parse(d.toString()) as ServerMessage;
  if (m.t === 'joined') console.log(`Joined ${m.code} as ${m.playerId}. token: ${m.token}`);
  else if (m.t === 'state') render(m.view);
  else if (m.t === 'error') console.log(`! ${m.message}`);
  else if (m.t === 'suggestion') console.log(`🎩 ${m.reply}${m.intent ? `  → type "${m.intent.kind === 'bet' ? 'bet ' + m.intent.amount : m.intent.action}" to confirm` : ''}`);
});
ws.on('close', () => process.exit(0));

const short: Record<string, 'hit' | 'stand' | 'double' | 'split'> = { h: 'hit', s: 'stand', d: 'double', p: 'split' };
createInterface({ input: process.stdin }).on('line', (line) => {
  const t = line.trim();
  const [w, n] = t.split(/\s+/);
  if (w === 'bet' && n) send({ t: 'bet', amount: Number(n) });
  else if (w && (short[w] || ['hit', 'stand', 'double', 'split'].includes(w))) send({ t: 'action', action: short[w] ?? (w as never) });
  else if (t.startsWith('/say ') || t) send({ t: 'say', text: t.replace(/^\/say /, '') });
});
