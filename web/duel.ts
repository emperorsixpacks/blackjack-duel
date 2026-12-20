import './polyfill.js';
import { Connection, Keypair, PublicKey, Transaction, type TransactionInstruction } from '@solana/web3.js';
import {
  actIx, createGameIx, decodeGame, delegateGameIx, DUEL_PROGRAM_ID, gamePda, joinGameIx, placeBetIx, setSessionIx, STAGE, STATUS, vaultPda, type GameState,
} from '../src/chain/duel.js';

// ---- config ----
const q = new URLSearchParams(location.search);
const SERVICE = q.get('service') ?? 'http://localhost:8787';
const BASE = new Connection(q.get('base') ?? 'https://api.devnet.solana.com', 'confirmed');
let ER = new Connection('https://devnet.magicblock.app', 'confirmed');
const RATE = 1000n; // lamports per chip
const BANKROLL = 1000n;

interface Wallet { publicKey: PublicKey; connect(): Promise<unknown>; signTransaction(tx: Transaction): Promise<Transaction>; }
const provider = () => (window as unknown as { solana?: Wallet }).solana;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
document.getElementById('app')!.innerHTML = `
  <h1>♠ Blackjack Duel <small class="chips">on-chain · devnet</small></h1>
  <div id="err"></div>
  <div class="panel" id="wallet"></div>
  <div class="panel" id="setup" hidden>
    <div class="row"><button id="create">Create game (1000 chips = 0.001 SOL)</button>
      <input id="gid" placeholder="game id" size="16" /><button id="join" class="ghost">Join</button></div>
    <p class="chips">Each player escrows 0.001 SOL; the dealer service escrows a house stake. Everything is paid out from the vault when the match ends. Devnet only: do not use real funds.</p>
  </div>
  <div id="game" hidden>
    <div class="bar"><span>Game <span class="code" id="gameid"></span></span><span id="status"></span></div>
    <div id="table" class="panel"></div>
    <div class="panel" id="controls"></div>
    <div class="panel" id="fair"></div>
  </div>`;

const showErr = (m: string) => { $('err').innerHTML = `<div class="err">${esc(m)}</div>`; setTimeout(() => ($('err').innerHTML = ''), 6000); };
let wallet: Wallet | null = null;
let gameId: bigint | null = null;
let busy = false;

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
  tx.feePayer = wallet!.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  if (session) { tx.feePayer = session.publicKey; tx.sign(session); } // rollup fees are free, so the key needs no balance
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
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `${path} failed`);
};
async function guarded(fn: () => Promise<void>) { if (busy) return; busy = true; try { await fn(); } catch (e) { showErr((e as Error).message); } finally { busy = false; } }

// ---- wallet ----
function renderWallet() {
  $('wallet').innerHTML = wallet
    ? `Wallet <code>${esc(wallet.publicKey.toBase58())}</code>`
    : `<button id="connect">Connect wallet</button> <span class="chips">${provider() ? '' : 'No Solana wallet found (install Phantom, set it to devnet).'}</span>`;
  $('setup').hidden = !wallet || !!gameId;
  if (!wallet) $('connect').onclick = () => guarded(async () => {
    const p = provider(); if (!p) throw new Error('No Solana wallet found');
    await p.connect(); wallet = p; renderWallet();
    const saved = localStorage.getItem('bjduel/game'); if (saved) enter(BigInt(saved));
  });
}
renderWallet();

$('create').onclick = () => guarded(async () => {
  const info = await (await fetch(SERVICE + '/info')).json() as { dealer: string; maxHouseLamports: number };
  const id = BigInt(Date.now());
  const buyIn = BANKROLL * RATE;
  await sign(BASE, [createGameIx({
    creator: wallet!.publicKey, gameId: id, dealer: new PublicKey(info.dealer), bankroll: BANKROLL, minBet: 10n, maxBet: 100n, maxRounds: 5,
    lamportsPerChip: RATE, houseStake: buyIn * 2n,
  }), setSessionIx(wallet!.publicKey, id, sessionKey(id, true)!.publicKey)]);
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

/** Bets and actions: signed by the session key when there is one (no popup), else by the wallet. */
const playKey = () => sessionKey(gameId!)?.publicKey ?? wallet!.publicKey;
const playTx = (ix: TransactionInstruction) => sign(ER, [ix], sessionKey(gameId!));

// ---- polling + rendering ----
/** The base-layer owner tells which layer holds the live state: while delegated, the delegation program owns it. */
async function readGame(): Promise<{ g: GameState; layer: 'base' | 'rollup' } | null> {
  const id = gamePda(gameId!);
  const b = await BASE.getAccountInfo(id, 'confirmed');
  if (!b) return null;
  if (b.owner.equals(DUEL_PROGRAM_ID)) return { g: decodeGame(b.data), layer: 'base' };
  const er = await ER.getAccountInfo(id, 'confirmed');
  return er ? { g: decodeGame(er.data), layer: 'rollup' } : null;
}
async function loop() {
  for (;;) {
    try { const r = await readGame(); if (r) render(r.g, r.layer); } catch { /* transient RPC error */ }
    await new Promise((r) => setTimeout(r, 1200));
  }
}

const NAMES = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const card = (c: number) => { const s = Math.floor(c / 13), red = s === 1 || s === 2; return `<div class="playing-card ${red ? 'red' : ''}"><span>${NAMES[c % 13]}</span><span class="s">${'♠♥♦♣'[s]}</span></div>`; };
const mine = (g: GameState) => g.players.findIndex((p) => p.equals(wallet!.publicKey));

function render(g: GameState, layer: string) {
  const me = mine(g);
  const label = ['Waiting for opponent', 'Betting', 'Dealer is shuffling…', 'Playing', 'Match over: settling', 'Settled'][g.status] ?? '';
  $('status').textContent = `${label} · round ${Math.min(g.roundsPlayed + 1, g.maxRounds)}/${g.maxRounds} · ${layer}`;
  let html = `<div class="seat"><h3>Dealer</h3><div class="hand">${g.round.dealerCards.map(card).join('')}${g.status === STATUS.inRound && g.round.dealerCards.length < 2 ? '<div class="playing-card down">?</div>' : ''}</div></div>`;
  g.players.forEach((p, i) => {
    const rp = g.status >= STATUS.inRound || g.round.stage === STAGE.settled ? g.round.players[i] : undefined;
    html += `<div class="seat ${i === me ? 'me' : ''}"><h3>${i === me ? 'You' : 'Opponent'} <span class="chips">${g.bankrolls[i]} chips · <code>${esc(p.toBase58().slice(0, 6))}…</code>${g.betPlaced[i] ? ' · bet in' : ''}</span></h3><div class="hands">`;
    rp?.hands.forEach((h) => { html += `<div class="hand">${h.cards.map(card).join('')}<small>bet ${h.bet}${h.outcome ? ` · <span class="result ${h.outcome}">${h.outcome}</span>` : ''}</small></div>`; });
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
      const ident = (await (await fetch(ER.rpcEndpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"getIdentity"}' })).json() as { result: { identity: string } }).result.identity;
      await sign(BASE, [delegateGameIx(wallet!.publicKey, gameId!, new PublicKey(ident))]);
      await post('/start', { gameId: gameId!.toString() });
    });
  } else if (g.status === STATUS.betting && !g.betPlaced[me]) {
    c.innerHTML = `<div class="row">Bet: ${[10, 50, 100].map((b) => `<button data-bet="${b}">${b}</button>`).join('')}</div><p class="chips">Bets and actions are signed by a throwaway key you authorised when you joined: no wallet popups. It can only play this game; payouts always go to your wallet.</p>`;
    c.querySelectorAll<HTMLButtonElement>('[data-bet]').forEach((b) => (b.onclick = () => guarded(async () => { await playTx(placeBetIx(playKey(), gameId!, BigInt(b.dataset.bet!))); })));
  } else if (myTurn) {
    c.innerHTML = `<div class="row">${(['hit', 'stand', 'double', 'split'] as const).map((a) => `<button data-a="${a}">${a}</button>`).join('')}</div>`;
    c.querySelectorAll<HTMLButtonElement>('[data-a]').forEach((b) => (b.onclick = () => guarded(async () => { await playTx(actIx(playKey(), gameId!, b.dataset.a as never)); })));
  } else if (g.status === STATUS.settled) {
    c.innerHTML = `<div class="big">Match settled. You hold ${g.bankrolls[me]} chips = ${(g.bankrolls[me]! * RATE).toString()} lamports, paid from the vault.</div><button id="new" class="ghost">New game</button>`;
    $('new').onclick = () => { localStorage.removeItem('bjduel/game'); location.reload(); };
  } else c.innerHTML = `<p class="chips">${g.status === STATUS.finished ? 'Undelegating and paying out…' : 'Waiting for the other side…'}</p>`;
  void vaultPda;
}
