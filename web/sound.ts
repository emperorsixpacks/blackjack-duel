/** Sound effects, synthesised with Web Audio (no asset files). Muted state is remembered; audio starts only after a user gesture. */
let ctx: AudioContext | null = null;
let muted = localStorage.getItem('bj/muted') === '1';
const reduced = () => false;

function ac(): AudioContext | null {
  if (muted) return null;
  try {
    ctx ??= new (window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    if (ctx.state === 'suspended') void ctx.resume();
    return ctx;
  } catch { return null; }
}

function tone(freq: number, start: number, dur: number, type: OscillatorType = 'sine', vol = 0.12, slideTo?: number) {
  const a = ac(); if (!a) return;
  const t = a.currentTime + start;
  const o = a.createOscillator(), g = a.createGain();
  o.type = type; o.frequency.setValueAtTime(freq, t);
  if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(a.destination); o.start(t); o.stop(t + dur + 0.02);
}

function noise(start: number, dur: number, vol = 0.1, hp = 2000) {
  const a = ac(); if (!a) return;
  const t = a.currentTime + start;
  const buf = a.createBuffer(1, Math.max(1, Math.floor(a.sampleRate * dur)), a.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length);
  const s = a.createBufferSource(); s.buffer = buf;
  const f = a.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = hp;
  const g = a.createGain(); g.gain.value = vol;
  s.connect(f).connect(g).connect(a.destination); s.start(t);
}

export type Cue = 'click' | 'deal' | 'chip' | 'win' | 'lose' | 'push' | 'bust' | 'match-win' | 'match-lose' | 'ready';

const cues: Record<Cue, () => void> = {
  click: () => tone(520, 0, 0.05, 'square', 0.04),
  deal: () => { noise(0, 0.09, 0.12, 2500); tone(180, 0, 0.06, 'triangle', 0.05, 90); },
  chip: () => { tone(1800, 0, 0.07, 'triangle', 0.07, 1300); tone(2300, 0.05, 0.08, 'triangle', 0.05, 1700); },
  win: () => { tone(523, 0, 0.12, 'triangle'); tone(659, 0.09, 0.12, 'triangle'); tone(784, 0.18, 0.22, 'triangle'); },
  lose: () => { tone(330, 0, 0.16, 'sawtooth', 0.06, 260); tone(220, 0.14, 0.26, 'sawtooth', 0.06, 150); },
  push: () => { tone(440, 0, 0.12, 'sine'); tone(440, 0.16, 0.12, 'sine'); },
  bust: () => { tone(200, 0, 0.3, 'square', 0.07, 70); noise(0, 0.12, 0.08, 800); },
  'match-win': () => [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.12, 0.3, 'triangle', 0.13)),
  'match-lose': () => [392, 330, 262, 196].forEach((f, i) => tone(f, i * 0.16, 0.34, 'sawtooth', 0.06)),
  ready: () => { tone(660, 0, 0.1, 'sine'); tone(990, 0.1, 0.16, 'sine'); },
};

export function play(c: Cue) { if (!reduced()) cues[c](); }
export const isMuted = () => muted;
export function setMuted(m: boolean) { muted = m; localStorage.setItem('bj/muted', m ? '1' : '0'); if (!m) play('ready'); }

/** Turns successive table snapshots into cues: new cards, hand results, bust, match end. Call `reset()` when the view is replaced. */
export function tracker() {
  let cards = -1, results = '', over = '';
  return {
    reset() { cards = -1; results = ''; over = ''; },
    update(s: { cards: number; hands?: string[]; bust?: boolean; match?: 'win' | 'lose' | 'draw' | null }) {
      const first = cards < 0;
      const h = (s.hands ?? []).join(',');
      if (!first && s.cards > cards) play('deal');
      if (!first && h && h !== results) {
        const hs = s.hands!;
        play(hs.some((x) => x === 'win' || x === 'blackjack') ? 'win' : hs.every((x) => x === 'push') ? 'push' : 'lose');
      } else if (!first && s.bust && s.cards > cards) play('bust');
      const m = s.match ?? '';
      if (!first && m && m !== over) play(m === 'win' ? 'match-win' : m === 'lose' ? 'match-lose' : 'push');
      cards = s.cards; results = h; over = m;
    },
  };
}

/** Floating mute button; also gives every button a soft click. */
export function mountSoundUi() {
  const b = document.createElement('button');
  b.id = 'mute'; b.className = 'ghost'; b.type = 'button';
  const paint = () => { b.textContent = muted ? '🔇' : '🔊'; b.setAttribute('aria-label', muted ? 'Unmute sound' : 'Mute sound'); b.title = b.getAttribute('aria-label')!; };
  b.onclick = () => { setMuted(!muted); paint(); };
  paint();
  b.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:50;font-size:18px;padding:6px 10px;border-radius:999px';
  document.body.appendChild(b);
  document.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest('button');
    if (t && t.id !== 'mute') play((t as HTMLElement).dataset.bet || t.id === 'betcustom' ? 'chip' : 'click');
  });
}
