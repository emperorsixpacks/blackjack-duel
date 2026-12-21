import { wakeServer } from './server.js';
import { mountSoundUi } from './sound.js';
import { mount as mountPractice } from './practice.js';
import { mount as mountWager } from './wager.js';

const modes = {
  practice: { label: 'Practice', note: 'Free chips, two players, no wallet.', mount: mountPractice },
  wager: { label: 'Wager', note: 'Real escrow on Solana devnet, played on a MagicBlock rollup.', mount: mountWager },
} as const;
type Mode = keyof typeof modes;

const app = document.getElementById('app')!;
app.innerHTML = `
  <h1>♠ Blackjack Duel</h1>
  <nav class="row" id="tabs"></nav>
  <p class="chips" id="note"></p>
  <div id="mode"></div>`;
mountSoundUi();
let unmount: (() => void) | null = null;

function show(mode: Mode) {
  unmount?.();
  location.hash = mode;
  document.getElementById('tabs')!.innerHTML = (Object.keys(modes) as Mode[])
    .map((m) => `<button data-m="${m}" class="${m === mode ? '' : 'ghost'}">${modes[m].label}</button>`).join('');
  document.querySelectorAll<HTMLButtonElement>('#tabs [data-m]').forEach((b) => (b.onclick = () => show(b.dataset.m as Mode)));
  document.getElementById('note')!.textContent = modes[mode].note;
  const root = document.getElementById('mode')!;
  root.innerHTML = '';
  unmount = modes[mode].mount(root);
}
show((location.hash.slice(1) as Mode) in modes ? (location.hash.slice(1) as Mode) : 'practice');

// Keep the preloader up until the game server answers (it may be waking up), then fade it out.
const pre = document.getElementById('preloader');
const msg = document.getElementById('pl-msg');
const dismiss = () => { pre?.classList.add('done'); setTimeout(() => pre?.remove(), 600); };
if (pre) {
  const t0 = performance.now();
  if (msg) msg.textContent = 'Waking the game server…';
  void wakeServer((s) => { if (msg && s >= 3) msg.textContent = `Waking the game server… ${s}s (first visit can take a minute)`; }).then((up) => {
    if (!up && msg) msg.textContent = 'Server is slow to respond. Opening anyway…';
    setTimeout(dismiss, Math.max(up ? 0 : 1200, 600 - (performance.now() - t0)));
  });
}
