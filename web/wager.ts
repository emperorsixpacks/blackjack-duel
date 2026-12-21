import { ensureUp } from './server.js';
import { tracker } from './sound.js';
import './polyfill.js';
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from '@solana/web3.js';
import { commitmentOf } from '../src/fair/derive.js';
import {
  actIx, createGameIx, decodeDeal, dealPda, decodeGame, delegateGameIx, DUEL_PROGRAM_ID, gamePda, initDealIx, joinGameIx, lastRoundMatchesSeed,
  placeBetIx, setSessionIx, STAGE, STATUS, type GameState,
} from '../src/chain/duel.js';
import { disconnectWallet, openWalletModal, watchWallet, type Wallet } from './wallet.js';
import { teeConnection, TEE_URL } from '../src/chain/tee.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

interface Suggestion { reply: string; intent: { kind: 'action'; action: string } | { kind: 'bet'; amount: number } | null }

const RATE = 1000n; // lamports per chip
const BANKROLL = 1000n;
const NAMES = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const card = (c: number) => { const s = Math.floor(c / 13), red = s === 1 || s === 2; return `<div class="playing-card ${red ? 'red' : ''}"><span>${NAMES[c % 13]}</span><span class="s">${'♠♥♦♣'[s]}</span></div>`; };

/** On-chain mode: wallet-signed escrow and play on a MagicBlock rollup, with the AI dealer from the dealer service. */
export function mount(root: HTMLElement): () => void {
  const q = new URLSearchParams(location.search);
  const SERVICE = q.get('service') ?? (import.meta.env.VITE_SERVICE_URL as string | undefined) ?? `http://${location.hostname || 'localhost'}:8080`;
  const BASE = new Connection(q.get('base') ?? 'https://api.devnet.solana.com', 'confirmed');
  const ER_URL = q.get('er') ?? TEE_URL;
  /** TEE rollup: every call needs a token. The throwaway session key signs for it, so there is no wallet popup. */
  let erConn: Connection | null = null;
  const er = async () => {
    if (erConn) return erConn;
    const k = sessionKey(gameId!);
    if (!k) throw new Error('This browser has no session key for this game, so it cannot read the private rollup.');
    return (erConn = await teeConnection(ER_URL, k));
  };
  const $ = <T extends HTMLElement>(id: string) => root.querySelector('#' + id) as T;

  let alive = true;
  let wallet: Wallet | null = null;
  let gameId: bigint | null = null;
  let last: GameState | null = null;
  let busy = false;
  let dealerLine = '';
  let fairness: ({ commitment: string; matchId: string; vrf: { ref: string } | null; reveal: string | null } | { mode: 'tee' }) | null = null;
  let suggestion: Suggestion | null = null;
  let seedAudit: 'pending' | 'ok' | 'bad' = 'pending';

  root.innerHTML = `
    <div id="err"></div>
    <div class="panel" id="wallet"></div>
    <div class="panel" id="setup" hidden>
      <div class="row"><button id="create">Create game (1000 chips = 0.001 SOL)</button>
        <input id="gid" placeholder="game id" size="16" /><button id="join" class="ghost">Join</button></div>
      <p class="chips">Each player escrows 0.001 SOL and the dealer service escrows a house stake. Everything is paid out from the vault when the match ends. Devnet only: do not use real funds.</p>
    </div>
    <div id="game" hidden>
      <div class="bar"><span>Game <span class="code" id="gameid"></span></span><span id="status"></span></div>
      <div id="table" class="panel"></div>
      <div class="dealer-line" id="line"></div>
      <div class="panel" id="controls"></div>
      <div class="row"><input id="say" placeholder="Talk to the dealer (e.g. 'hit me', 'bet 50')" style="flex:1" maxlength="200" /><button id="send" class="ghost">Say</button></div>
      <div class="suggest" id="suggest"></div>
      <div class="panel" id="fair"></div>
    </div>`;

  const showErr = (m: string) => { $('err').innerHTML = `<div class="err">${esc(m)}</div>`; setTimeout(() => { if (alive) $('err').innerHTML = ''; }, 6000); };

  /** Throwaway key for this game: authorised once (in the create/join transaction), then plays without wallet popups. */
  const sessionKey = (id: bigint, create = false): Keypair | null => {
    const k = `bjduel/session/${id}`;
    const saved = localStorage.getItem(k);
    if (saved) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(saved)));
    if (!create) return null;
    const kp = Keypair.generate();
    localStorage.setItem(k, JSON.stringify([...kp.secretKey]));
    return kp;
  };

  async function sign(conn: Connection, ixs: TransactionInstruction[], session?: Keypair | null) {
    const tx = new Transaction().add(...ixs);
    tx.feePayer = session ? session.publicKey : wallet!.publicKey;
    tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
    if (session) tx.sign(session); // rollup fees are free, so the session key needs no balance
    const signed = session ? tx : await wallet!.signTransaction(tx);
    const sig = await conn.sendRawTransaction(signed.serialize(), { skipPreflight: true });
    for (let i = 0; i < 80; i++) {
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st?.err) throw new Error(`transaction failed: ${JSON.stringify(st.err)}`);
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error('transaction not confirmed');
  }
  const post = async (path: string, body: object) => {
    const r = await fetch(SERVICE + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j as { error?: string }).error ?? `${path} failed`);
    return j;
  };
  async function guarded(fn: () => Promise<void>) { if (busy) return; busy = true; try { if (!(await ensureUp((s) => showErr(`Waking the game server… ${s}s`)))) throw new Error('Game server is not responding yet. Try again in a moment.'); await fn(); } catch (e) { showErr((e as Error).message); } finally { busy = false; } }

  // ---- wallet + setup ----
  function renderWallet() {
    $('wallet').innerHTML = wallet
      ? `Wallet <code>${esc(wallet.publicKey.toBase58())}</code> <button id="disc" class="ghost">Disconnect</button>`
      : `<button id="connect">Connect wallet</button> <span class="chips">Phantom, Solflare or any WalletConnect wallet. Set it to devnet.</span>`;
    $('setup').hidden = !wallet || !!gameId;
    if (wallet) $('disc').onclick = () => void disconnectWallet();
    else $('connect').onclick = () => void openWalletModal();
  }
  renderWallet();
  const stopWatching = watchWallet((w) => {
    wallet = w; renderWallet();
    const saved = localStorage.getItem('bjduel/game');
    if (w && saved && !gameId) enter(BigInt(saved));
  });

  $('create').onclick = () => guarded(async () => {
    const info = await (await fetch(SERVICE + '/info')).json() as { dealer: string };
    const id = BigInt(Date.now());
    await sign(BASE, [createGameIx({
      creator: wallet!.publicKey, gameId: id, dealer: new PublicKey(info.dealer), bankroll: BANKROLL, minBet: 10n, maxBet: 100n, maxRounds: 5,
      lamportsPerChip: RATE, houseStake: BANKROLL * RATE * 2n, privateDeal: true,
    }), initDealIx(wallet!.publicKey, id), setSessionIx(wallet!.publicKey, id, sessionKey(id, true)!.publicKey)]);
    await post('/fund', { gameId: id.toString() });
    enter(id);
  });
  $('join').onclick = () => guarded(async () => {
    const id = BigInt(($('gid') as HTMLInputElement).value.trim());
    await sign(BASE, [joinGameIx(wallet!.publicKey, id), setSessionIx(wallet!.publicKey, id, sessionKey(id, true)!.publicKey)]);
    enter(id);
  });
  function enter(id: bigint) {
    gameId = id; localStorage.setItem('bjduel/game', id.toString());
    $('setup').hidden = true; $('game').hidden = false; $('gameid').textContent = id.toString();
    void loop();
  }

  // ---- play ----
  const playKey = () => sessionKey(gameId!)?.publicKey ?? wallet!.publicKey;
  const playTx = async (ix: TransactionInstruction) => sign(await er(), [ix], sessionKey(gameId!));
  const doBet = (amount: number) => guarded(async () => { await playTx(placeBetIx(playKey(), gameId!, BigInt(amount))); });
  const doAct = (action: string) => guarded(async () => { await playTx(actIx(playKey(), gameId!, action as never)); });

  const doSay = () => guarded(async () => {
    const i = $<HTMLInputElement>('say'); const text = i.value.trim(); i.value = '';
    if (!text) return;
    const r = await post('/say', { gameId: gameId!.toString(), player: wallet!.publicKey.toBase58(), text }) as unknown as Suggestion;
    suggestion = r; renderSuggestion();
  });
  $('send').onclick = () => void doSay();
  $('say').addEventListener('keydown', (e) => e.key === 'Enter' && void doSay());
  function renderSuggestion() {
    const s = $('suggest');
    s.innerHTML = suggestion ? `<span>🎩 ${esc(suggestion.reply)}</span>` : '';
    const it = suggestion?.intent;
    if (!it) return;
    const b = document.createElement('button');
    b.className = 'ghost';
    b.textContent = it.kind === 'bet' ? `Bet ${it.amount}` : `Confirm: ${it.action}`;
    b.onclick = () => { suggestion = null; renderSuggestion(); void (it.kind === 'bet' ? doBet(it.amount) : doAct(it.action)); };
    s.append(b);
  }

  // ---- polling + rendering ----
  /** The base-layer owner tells which layer holds the live state: while delegated, the delegation program owns it. */
  async function readGame(): Promise<{ g: GameState; layer: 'base' | 'rollup' } | null> {
    const id = gamePda(gameId!);
    const b = await BASE.getAccountInfo(id, 'confirmed');
    if (!b) return null;
    if (b.owner.equals(DUEL_PROGRAM_ID)) return { g: decodeGame(b.data), layer: 'base' };
    const live = await (await er()).getAccountInfo(id, 'confirmed');
    return live ? { g: decodeGame(live.data), layer: 'rollup' } : null;
  }
  async function readService() {
    try {
      const j = await (await fetch(`${SERVICE}/status/${gameId}`)).json() as { dealerLine?: { text: string }; fairness?: typeof fairness };
      if (j.dealerLine?.text && j.dealerLine.text !== dealerLine) { dealerLine = j.dealerLine.text; $('line').textContent = `“${dealerLine}”`; }
      fairness = j.fairness ?? null;
      void auditSeed();
    } catch { /* service briefly unreachable */ }
  }
  /** After the match the seed account returns to the base layer: check the last round against the deck it derives. */
  async function auditSeed() {
    if (seedAudit !== 'pending' || !last || last.status < STATUS.finished) return;
    const a = await BASE.getAccountInfo(dealPda(gameId!), 'confirmed');
    const b = await BASE.getAccountInfo(gamePda(gameId!), 'confirmed');
    if (!a || !b || !a.owner.equals(DUEL_PROGRAM_ID) || !b.owner.equals(DUEL_PROGRAM_ID)) return;
    const d = decodeDeal(a.data);
    if (d.ready) seedAudit = lastRoundMatchesSeed(decodeGame(b.data), d.seed) ? 'ok' : 'bad';
  }
  async function loop() {
    while (alive) {
      try { const r = await readGame(); if (r) { last = r.g; render(r.g, r.layer); } await readService(); renderFair(); } catch { /* transient RPC error */ }
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  const mine = (g: GameState) => g.players.findIndex((p) => p.equals(wallet!.publicKey));
  const snd = tracker();
  function render(g: GameState, layer: string) {
    const me = mine(g);
    {
      const settledRound = g.round.stage === STAGE.settled;
      const mineHands = me >= 0 ? g.round.players[me]?.hands : undefined;
      snd.update({
        cards: g.round.dealerCards.length + g.round.players.reduce((n, pl) => n + pl.hands.reduce((m, h) => m + h.cards.length, 0), 0),
        hands: settledRound && mineHands ? mineHands.map((h) => String(h.outcome ?? '')) : undefined,
        match: g.status === STATUS.settled && me >= 0
          ? (g.bankrolls[me]! > g.bankrolls[1 - me]! ? 'win' : g.bankrolls[me]! < g.bankrolls[1 - me]! ? 'lose' : 'draw') : null,
      });
    }
    const label = ['Waiting for opponent', 'Betting', 'Dealer is shuffling…', 'Playing', 'Match over: settling', 'Settled'][g.status] ?? '';
    $('status').textContent = `${label} · round ${Math.min(g.roundsPlayed + 1, g.maxRounds)}/${g.maxRounds} · ${layer}`;
    let html = `<div class="seat"><h3>Dealer</h3><div class="hand">${g.round.dealerCards.map(card).join('')}${g.status === STATUS.inRound && g.round.dealerCards.length < 2 ? '<div class="playing-card down">?</div>' : ''}</div></div>`;
    g.players.forEach((p, i) => {
      const rp = g.status >= STATUS.inRound || g.round.stage === STAGE.settled ? g.round.players[i] : undefined;
      html += `<div class="seat ${i === me ? 'me' : ''}"><h3>${i === me ? 'You' : 'Opponent'} <span class="chips">${g.bankrolls[i]} chips · <code>${esc(p.toBase58().slice(0, 6))}…</code>${g.betPlaced[i] ? ' · bet in' : ''}</span></h3><div class="hands">`;
      rp?.hands.forEach((h) => { html += `<div class="hand">${h.cards.map(card).join('')}<small>bet ${h.bet}${h.outcome && g.round.stage === STAGE.settled ? ` · <span class="result ${h.outcome}">${h.outcome}</span>` : ''}</small></div>`; });
      html += '</div></div>';
    });
    $('table').innerHTML = html;

    const c = $('controls');
    const myTurn = g.status === STATUS.inRound && g.round.stage === STAGE.awaitAction && g.round.turnPlayer === me;
    if (me < 0) c.innerHTML = '<p class="chips">Spectating.</p>';
    else if (g.status === STATUS.waiting) c.innerHTML = `<p>Share game id <span class="code">${gameId}</span> with your opponent.</p>`;
    else if (g.status === STATUS.betting && layer === 'base') {
      c.innerHTML = '<p>Both players seated. Hand the game to the rollup (either player can do this):</p><button id="start">Start match</button>';
      $('start').onclick = () => guarded(async () => {
        const ident = (await (await fetch(ER_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}' })).json() as { result: { identity: string } }).result.identity;
        await sign(BASE, [delegateGameIx(wallet!.publicKey, gameId!, new PublicKey(ident))]);
        await post('/start', { gameId: gameId!.toString() });
      });
    } else if (g.status === STATUS.betting && !g.betPlaced[me]) {
      c.innerHTML = `<div class="row">Bet: ${[10, 50, 100].map((b) => `<button data-bet="${b}">${b}</button>`).join('')}</div><p class="chips">Bets and actions are signed by a throwaway key you authorised when you joined: no wallet popups. It can only play this game; payouts always go to your wallet.</p>`;
      c.querySelectorAll<HTMLButtonElement>('[data-bet]').forEach((b) => (b.onclick = () => void doBet(Number(b.dataset.bet))));
    } else if (myTurn) {
      c.innerHTML = `<div class="row">${(['hit', 'stand', 'double', 'split'] as const).map((a) => `<button data-a="${a}">${a}</button>`).join('')}</div>`;
      c.querySelectorAll<HTMLButtonElement>('[data-a]').forEach((b) => (b.onclick = () => void doAct(b.dataset.a!)));
    } else if (g.status === STATUS.settled) {
      c.innerHTML = `<div class="big">Match settled. You hold ${g.bankrolls[me]} chips = ${(g.bankrolls[me]! * RATE).toString()} lamports, paid from the vault.</div><button id="new" class="ghost">New game</button>`;
      $('new').onclick = () => { localStorage.removeItem('bjduel/game'); location.reload(); };
    } else c.innerHTML = `<p class="chips">${g.status === STATUS.finished ? 'Undelegating and paying out…' : 'Waiting for the other side…'}</p>`;
  }

  function renderFair() {
    const f = fairness;
    if (!f) { $('fair').innerHTML = '<span class="chips">Fairness data appears once the match starts.</span>'; return; }
    if ('mode' in f) {
      const verdict = seedAudit === 'ok' ? '<p class="ok">✔ Checked in your browser: the seed revealed after the match derives exactly the cards that were dealt in the last round.</p>'
        : seedAudit === 'bad' ? '<p class="bad">✘ The revealed seed does NOT derive the cards that were dealt.</p>'
        : '<p class="chips">The seed is revealed when the match ends; this page then checks the cards against it.</p>';
      $('fair').innerHTML = `<details ${seedAudit !== 'pending' ? 'open' : ''}><summary>Provably fair deck (private deal)</summary>
        <p class="chips">The deck comes from a VRF seed that lives in an account no wallet can read, not even the dealer service's. The program itself derives each card from it and writes only the cards the rules ask for, so nobody, including the dealer service, knows what is coming. The seed is published when the match ends.</p>
        <p class="chips">Trust: this relies on MagicBlock's TEE validator keeping the account private while it runs. It replaces the dealer service as the party that could see the deck.</p>${verdict}</details>`;
      return;
    }
    let verdict = '';
    if (f.reveal) {
      const ok = bytesToHex(commitmentOf(hexToBytes(f.reveal), f.matchId)) === f.commitment;
      verdict = ok ? '<p class="ok">✔ Checked in your browser: the revealed secret matches the commitment published before the randomness existed.</p>'
        : '<p class="bad">✘ The revealed secret does NOT match the commitment.</p>';
    }
    $('fair').innerHTML = `<details ${f.reveal ? 'open' : ''}><summary>Provably fair deck</summary>
      <p class="chips">The dealer committed to a secret before the VRF value existed. Every card is committed in a Merkle root before it is dealt and opened on-chain; the program rejects any card that doesn't match.</p>
      <p>Commitment <code>${esc(f.commitment)}</code></p>
      <p>VRF ${f.vrf ? `<code>${esc(f.vrf.ref)}</code>` : '<em>pending</em>'}</p>
      <p>Secret ${f.reveal ? `<code>${esc(f.reveal)}</code>` : '<em>revealed when the match ends</em>'}</p>${verdict}
      <p class="chips">The dealer service still knows the deck while it plays. It can't change a card (the program checks each one) or touch bets and money. The hole card is not on-chain until it is needed.</p></details>`;
  }

  function cleanup() { /* the poll loop stops on alive=false */ }
  return () => { alive = false; stopWatching(); cleanup(); };
}
