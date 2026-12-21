import { ensureUp } from './server.js';
import { tracker } from './sound.js';
import type { Card } from '../src/cards.js';
import { rankValue } from '../src/cards.js';
import { verifyTranscript, type Transcript } from '../src/fair/verify.js';
import type { ClientMessage, Intent, ServerMessage, TableView } from '../src/server/protocol.js';

export function mount(root: HTMLElement): () => void {
  let alive = true;

  const WS_URL = new URLSearchParams(location.search).get('ws') ?? (import.meta.env.VITE_WS_URL as string | undefined) ?? `ws://${location.hostname || 'localhost'}:8080`;
  const SAVE = 'bjduel/session';

  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  const $ = <T extends HTMLElement>(id: string) => root.querySelector('#' + id) as T;

  root.innerHTML = `
    <div id="err"></div>
    <section id="lobby" class="panel">
      <div class="row"><input id="name" placeholder="Your name" maxlength="20" /></div>
      <div class="row" style="margin-top:10px">
        <button id="create">Create table</button>
        <input id="code" placeholder="CODE" maxlength="4" size="6" style="text-transform:uppercase" />
        <button id="join" class="ghost">Join</button>
      </div>
      <p class="chips">Two players, one AI dealer. The dealer talks but never touches cards, bets or money.</p>
    </section>
    <section id="game" hidden>
      <div class="bar"><span>Table <span class="code" id="tcode"></span></span><span id="status"></span><span class="timer" id="timer"></span></div>
      <div id="table"></div>
      <div class="dealer-line" id="line"></div>
      <div class="panel" id="controls"></div>
      <div class="row"><input id="say" placeholder="Talk to the dealer (e.g. 'hit me', 'bet 50')" style="flex:1" maxlength="200" /><button id="send" class="ghost">Say</button></div>
      <div class="suggest" id="suggest"></div>
      <div class="panel" id="fair"></div>
    </section>`;

  let ws: WebSocket | null = null;
  let view: TableView | null = null;
  let me: { code: string; token: string } | null = JSON.parse(localStorage.getItem(SAVE) ?? 'null');
  let transcript: Transcript | null = null;
  let lastSeq = -1;

  const send = (m: ClientMessage) => ws?.readyState === 1 && ws.send(JSON.stringify(m));
  const showErr = (m: string) => { $('err').innerHTML = m ? `<div class="err">${esc(m)}</div>` : ''; if (m) setTimeout(() => ($('err').innerHTML = ''), 4000); };

  async function connect(first: ClientMessage) {
    showErr('');
    if (!(await ensureUp((s) => showErr(`Waking the game server… ${s}s`)))) return showErr(`Can't reach the game server at ${WS_URL}`);
    showErr('');
    ws?.close();
    ws = new WebSocket(WS_URL);
    ws.onopen = () => send(first);
    ws.onerror = () => showErr(`Can't reach the game server at ${WS_URL}`);
    ws.onclose = () => { if (alive && view) setTimeout(() => me && connect({ t: 'reconnect', ...me }), 1500); };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data) as ServerMessage;
      if (m.t === 'joined') { me = { code: m.code, token: m.token }; localStorage.setItem(SAVE, JSON.stringify(me)); }
      else if (m.t === 'state') { view = m.view; render(); if (view.outcome && !transcript) send({ t: 'transcript' }); }
      else if (m.t === 'error') { showErr(m.message); if (!view) { localStorage.removeItem(SAVE); me = null; } }
      else if (m.t === 'suggestion') showSuggestion(m.reply, m.intent);
      else if (m.t === 'transcript') { transcript = m.transcript; render(); }
    };
  }

  const name = () => ($<HTMLInputElement>('name').value.trim() || 'Player');
  $('create').onclick = () => connect({ t: 'create', name: name() });
  $('join').onclick = () => connect({ t: 'join', code: $<HTMLInputElement>('code').value.trim().toUpperCase(), name: name() });
  const doSay = () => { const i = $<HTMLInputElement>('say'); if (i.value.trim()) send({ t: 'say', text: i.value.trim() }); i.value = ''; };
  $('send').onclick = doSay;
  $('say').addEventListener('keydown', (e) => e.key === 'Enter' && doSay());
  if (me) connect({ t: 'reconnect', ...me });

  // ---- rendering ----

  const SUIT = { S: '♠', H: '♥', D: '♦', C: '♣' } as const;
  const cardHtml = (c: Card | null) => c
    ? `<div class="playing-card ${c.suit === 'H' || c.suit === 'D' ? 'red' : ''}"><span>${c.rank}</span><span class="s">${SUIT[c.suit]}</span></div>`
    : '<div class="playing-card down">?</div>';

  function total(cards: (Card | null)[]): string {
    const real = cards.filter((c): c is Card => !!c);
    let t = real.reduce((s, c) => s + rankValue(c.rank), 0), aces = real.filter((c) => c.rank === 'A').length;
    while (t > 21 && aces--) t -= 10;
    const soft = real.some((c) => c.rank === 'A') && t <= 21 && real.reduce((s, c) => s + (c.rank === 'A' ? 1 : rankValue(c.rank)), 0) + 10 === t;
    return `${soft && t < 21 ? 'soft ' : ''}${t}`;
  }

  const snd = tracker();
  function render() {
    const v = view!;
    {
      const mineRes = v.round?.result?.players.find((x) => x.id === v.you);
      const youBust = v.round?.players.find((x) => x.id === v.you)?.hands.some((h) => h.status === 'bust');
      snd.update({
        cards: (v.round?.dealer.length ?? 0) + (v.round?.players.reduce((n, pl) => n + pl.hands.reduce((m, h) => m + h.cards.length, 0), 0) ?? 0),
        hands: mineRes?.hands.map((h) => h.outcome),
        bust: youBust,
        match: v.outcome ? (v.outcome.winners.length === 1 ? (v.outcome.winners[0] === v.you ? 'win' : 'lose') : 'draw') : null,
      });
    }
    $('lobby').hidden = true; $('game').hidden = false;
    $('tcode').textContent = v.code;
    $('status').textContent = ({ waiting: 'Waiting for opponent', preparing: 'Shuffling (VRF)…', betting: 'Place your bets', playing: 'Playing', finished: 'Match over' })[v.phase] + ` · round ${Math.min(v.roundsPlayed + (v.phase === 'finished' ? 0 : 1), v.maxRounds)}/${v.maxRounds}`;

    const r = v.round;
    const results = new Map(r?.result?.players.map((p) => [p.id, p]) ?? []);
    let html = '';
    if (r) html += `<div class="seat"><h3>Dealer <span class="chips">${total(r.dealer)}</span></h3><div class="hand">${r.dealer.map(cardHtml).join('')}</div></div>`;
    for (const p of v.players) {
      const rp = r?.players.find((x) => x.id === p.id);
      const res = results.get(p.id);
      html += `<div class="seat ${p.id === v.you ? 'me' : ''}"><h3>${esc(p.name)}${p.id === v.you ? ' (you)' : ''}
        <span class="chips">${p.bankroll} chips${p.hasBet && v.phase === 'betting' ? ' · bet in' : ''}${p.connected ? '' : ' · away'}</span>
        ${res ? `<span class="chips">${res.net >= 0 ? '+' : ''}${res.net}</span>` : ''}</h3><div class="hands">`;
      rp?.hands.forEach((h, i) => {
        const o = res?.hands[i]?.outcome;
        const active = r?.turn?.playerId === p.id && r.turn.handIndex === i;
        html += `<div class="hand">${h.cards.map(cardHtml).join('')}<small>${total(h.cards)} · bet ${h.bet}${h.doubled ? ' (doubled)' : ''}${active ? ' · ◀ to act' : ''}
          ${o ? `<span class="result ${o}">${o}</span>` : h.status === 'bust' ? '<span class="result bust">bust</span>' : ''}</small></div>`;
      });
      html += '</div></div>';
    }
    $('table').innerHTML = html;

    if (v.dealerLine && v.dealerLine.seq !== lastSeq) { lastSeq = v.dealerLine.seq; $('line').textContent = `“${v.dealerLine.text}”`; }
    renderControls(v);
    renderFair(v);
  }

  function renderControls(v: TableView) {
    const c = $('controls');
    const mine = v.players.find((p) => p.id === v.you)!;
    if (v.outcome) {
      const won = v.outcome.winners.includes(v.you);
      c.innerHTML = `<div class="big">${v.outcome.winners.length === 0 || v.outcome.winners.length > 1 ? 'Draw' : won ? 'You won the duel 🎉' : 'You lost the duel'}${v.outcome.reason !== 'complete' ? ` (${v.outcome.reason})` : ''}</div>
        <p class="chips">${Object.entries(v.outcome.bankrolls).map(([id, b]) => `${esc(v.players.find((p) => p.id === id)?.name ?? id)}: ${b}`).join(' · ')}</p>
        <button id="again" class="ghost">New match</button>`;
      $('again').onclick = () => { localStorage.removeItem(SAVE); me = null; view = null; transcript = null; ws?.close(); location.reload(); };
    } else if (v.phase === 'waiting') {
      c.innerHTML = `<p>Share this code with your opponent: <span class="code">${v.code}</span></p>`;
    } else if (v.phase === 'betting' && !mine.hasBet) {
      const opts = [v.minBet, Math.round((v.minBet + v.maxBet) / 2), v.maxBet].filter((x, i, a) => a.indexOf(x) === i && x <= mine.bankroll);
      c.innerHTML = `<div class="row">Bet: ${opts.map((o) => `<button data-bet="${o}">${o}</button>`).join('')}
        <input id="amt" type="number" min="${v.minBet}" max="${Math.min(v.maxBet, mine.bankroll)}" value="${v.minBet}" style="width:90px" /><button id="betcustom" class="ghost">Bet</button></div>`;
      c.querySelectorAll<HTMLButtonElement>('[data-bet]').forEach((b) => (b.onclick = () => send({ t: 'bet', amount: Number(b.dataset.bet) })));
      $('betcustom').onclick = () => send({ t: 'bet', amount: Number($<HTMLInputElement>('amt').value) });
    } else if (v.legalActions.length) {
      c.innerHTML = `<div class="row">${(['hit', 'stand', 'double', 'split'] as const).map((a) => `<button data-a="${a}" ${v.legalActions.includes(a) ? '' : 'disabled'}>${a}</button>`).join('')}</div>`;
      c.querySelectorAll<HTMLButtonElement>('[data-a]').forEach((b) => (b.onclick = () => send({ t: 'action', action: b.dataset.a as never })));
    } else {
      c.innerHTML = `<p class="chips">${v.phase === 'preparing' ? 'Waiting for verifiable randomness…' : 'Waiting for the other player…'}</p>`;
    }
  }

  function renderFair(v: TableView) {
    const f = v.fairness;
    if (!f) { $('fair').innerHTML = '<span class="chips">Fairness proof not enabled on this server.</span>'; return; }
    let verdict = '';
    if (transcript) {
      const r = verifyTranscript(transcript);
      verdict = r.ok ? '<p class="ok">✔ Verified in your browser: every deck and every result was recomputed from the revealed secret and the VRF output.</p>'
        : `<p class="bad">✘ Verification failed: ${r.errors.map(esc).join('; ')}</p>`;
    }
    $('fair').innerHTML = `<details ${transcript ? 'open' : ''}><summary>Provably fair deck</summary>
      <p class="chips">The server committed to a secret before the randomness existed. Decks come from that secret and a VRF value it couldn't predict.</p>
      <p>Commitment <code>${esc(f.commitment)}</code></p>
      <p>VRF ${f.vrf ? `<code>${esc(f.vrf.ref)}</code>` : '<em>pending</em>'}</p>
      <p>Secret ${f.reveal ? `<code>${esc(f.reveal)}</code>` : '<em>revealed when the match ends</em>'}</p>${verdict}
      <p class="chips">Note: the server still sees the deck while playing; this proves it can't change it or cheat afterwards.</p></details>`;
  }

  function showSuggestion(reply: string, intent: Intent | null) {
    const s = $('suggest');
    s.innerHTML = `<span>🎩 ${esc(reply)}</span>`;
    if (!intent) return;
    const b = document.createElement('button');
    b.className = 'ghost';
    b.textContent = intent.kind === 'bet' ? `Bet ${intent.amount}` : `Confirm: ${intent.action}`;
    b.onclick = () => { send(intent.kind === 'bet' ? { t: 'bet', amount: intent.amount } : { t: 'action', action: intent.action }); s.innerHTML = ''; };
    s.append(b);
  }

  const timerId = setInterval(() => {
    const d = view?.deadline;
    $('timer').textContent = d && !view?.outcome ? `${Math.max(0, Math.ceil((d - Date.now()) / 1000))}s` : '';
  }, 250);

  function cleanup() { clearInterval(timerId); ws?.close(); }

  return () => { alive = false; cleanup(); };
}
