"""Synthesised track (drums, bass, pads, arpeggio; no samples) + ElevenLabs narration lines placed on the timeline, then muxed."""
import json, subprocess, wave
import numpy as np
O = 'out'; VO = 'vo'
T = json.load(open(f'{O}/timing.json'))
total = T['total']; SEG = T['seg']; LIVE = T['live_len']
sr = 44100; N = int((total + 1) * sr)
rng = np.random.default_rng(5)

def out_time(t):
    acc = 0.0
    for s0, e0, sp in SEG:
        if t < s0: return acc
        if t <= e0: return acc + (t - s0) / sp
        acc += (e0 - s0) / sp
    return acc

# ---- timeline ----
starts = {}; x = 0.0
for n in T['slide_order']: starts[n] = x; x += T['slides'][n]
live0 = x; x += LIVE
for n in T['outro_order']: starts[n] = x; x += T['slides'][n]
cues = {'title': 0.6, 'ideas': starts['pillars'] + 0.5, 'arch': starts['arch'] + 0.3, 'demo': starts['demo'] + 0.3,
        'recap': starts['recap'] + 0.4, 'end': starts['end'] + 0.4}
for n, src in [('connect', 0.5), ('create', 31.4), ('join', 47.4), ('seed', 64.5), ('ai', 85.5), ('session', 106.5), ('rounds', 135.5), ('match', 263.5), ('proof', 273.5)]:
    cues[n] = live0 + out_time(src)
print({k: round(v, 1) for k, v in cues.items()})

# ---- music ----
BPM = 112; beat = 60 / BPM; bar = 4 * beat
mus = np.zeros(N)
def add(buf, t, w, g=1.0):
    i = int(t * sr)
    if i < 0 or i >= len(buf): return
    e = min(len(buf), i + len(w)); buf[i:e] += w[:e - i] * g
tt = lambda d: np.arange(int(d * sr)) / sr
def kick():
    t = tt(0.32); f = 45 + 110 * np.exp(-t * 28); ph = 2 * np.pi * np.cumsum(f) / sr
    return np.sin(ph) * np.exp(-t * 9) * 1.0
def clap():
    t = tt(0.22); n = rng.standard_normal(len(t)); n = np.convolve(n, np.ones(3) / 3, 'same') - np.convolve(n, np.ones(30) / 30, 'same')
    return (n * np.exp(-t * 20) * 0.5 + np.sin(2 * np.pi * 190 * t) * np.exp(-t * 30) * 0.25)
def hat(open_=False):
    t = tt(0.25 if open_ else 0.05); n = rng.standard_normal(len(t)); n = n - np.convolve(n, np.ones(6) / 6, 'same')
    return n * np.exp(-t * (14 if open_ else 70)) * (0.22 if open_ else 0.16)
def midi(m): return 440 * 2 ** ((m - 69) / 12)
def bass(f, d):
    t = tt(d); w = np.sin(2 * np.pi * f * t) + 0.35 * np.sin(2 * np.pi * 2 * f * t) + 0.15 * (2 * ((f * t) % 1) - 1)
    return w * np.minimum(1, t / 0.01) * np.exp(-t * 2.2) * 0.55
def pluck(f):
    t = tt(0.5); w = np.sin(2 * np.pi * f * t) + 0.4 * np.sin(2 * np.pi * 2 * f * t + 0.5) + 0.2 * (2 * ((f * t) % 1) - 1)
    return w * np.exp(-t * 7) * 0.22
def pad(m_list, d):
    t = tt(d); w = sum(np.sin(2 * np.pi * midi(m) * t) + 0.5 * np.sin(2 * np.pi * midi(m) * 1.004 * t + 1.1) for m in m_list) / len(m_list)
    return w * np.minimum(1, t / 1.4) * np.minimum(1, (d - t) / 1.4) * 0.3
def riser(d):
    t = tt(d); n = rng.standard_normal(len(t)); n = n - np.convolve(n, np.ones(10) / 10, 'same')
    return n * (t / d) ** 2.2 * 0.5 + np.sin(2 * np.pi * (200 + 1800 * (t / d) ** 2) * t) * (t / d) ** 3 * 0.15
def whoosh():
    t = tt(0.55); n = rng.standard_normal(len(t)); n = n - np.convolve(n, np.ones(8) / 8, 'same')
    return n * np.sin(np.pi * np.minimum(1, t / 0.55)) ** 2 * 0.35
def impact():
    t = tt(1.4); return (np.sin(2 * np.pi * (60 * np.exp(-t * 3) + 30) * t) * np.exp(-t * 3.2) * 1.1 + rng.standard_normal(len(t)) * np.exp(-t * 14) * 0.25)

K, C, H, HO = kick(), clap(), hat(), hat(True)
chords = [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]]   # Am F C G
roots = [45, 41, 36, 43]
fs, fe = T['fast']; fast0, fast1 = live0 + fs, live0 + fe
def energy(t):
    if t < 5.2: return 0
    if t < live0: return 1
    if fast0 <= t < fast1: return 3
    if t < live0 + LIVE: return 2
    return 1
nb = int(total / bar) + 2
for b in range(nb):
    t0 = b * bar; e = energy(t0 + 0.1); ch = b % 4
    if e == 0 and b > 0: 
        add(mus, t0, pad(chords[ch], bar + 0.4), 0.9); continue
    add(mus, t0, pad(chords[ch], bar + 0.4), 0.8)
    for i in range(4):
        tb = t0 + i * beat
        if e >= 1 and i in (0, 2): add(mus, tb, K, 0.8 if e == 1 else 1.0)
        if e >= 2 and i in (1, 3): add(mus, tb, C, 0.9)
        if e >= 2 and i in (1, 3) and e == 3: add(mus, tb + beat / 2, C, 0.3)
        if e >= 2 or (e == 1 and i % 2 == 1):
            add(mus, tb, H, 1.0); add(mus, tb + beat / 2, HO if (e >= 2 and i % 2 == 1) else H, 0.9)
        if e == 3: add(mus, tb + beat / 4, H, 0.7); add(mus, tb + 3 * beat / 4, H, 0.7)
    if e >= 2:
        for i, on in enumerate([1, 0, 1, 1, 0, 1, 1, 0]):
            if on: add(mus, t0 + i * beat / 2, bass(midi(roots[ch]), beat / 2 + 0.1), 1.0)
        for i in range(16):
            tn = t0 + i * beat / 4
            m = chords[ch][(i * 2 // 3 + i) % 3] + 12 * (1 + (i % 8 == 7))
            add(mus, tn, pluck(midi(m)), 0.9 if e == 3 else 0.55)
    elif e == 1:
        for i in (0, 2): add(mus, t0 + i * beat, bass(midi(roots[ch]), beat + 0.1), 0.7)
# punctuation: impact on the title, risers into the demo and the fast-forward, whoosh on every chapter title, final hit
add(mus, 0.3, impact(), 0.9)
add(mus, live0 - 2.2, riser(2.2), 0.6); add(mus, live0, impact(), 0.7)
add(mus, fast0 - 2.0, riser(2.0), 0.6); add(mus, fast0, impact(), 0.5)
add(mus, fast1 - 1.5, riser(1.5), 0.5)
for t, _ in T['chaps']: add(mus, live0 + t - 0.05, whoosh(), 0.8)
add(mus, total - 2.2, impact(), 0.8)
mus = mus[:int((total + 0.3) * sr)]
mus *= np.minimum(1, np.arange(len(mus)) / (0.2 * sr)) * np.minimum(1, (len(mus) / sr - np.arange(len(mus)) / sr) / 1.2)
mus = np.tanh(mus * 1.1); mus = mus / np.abs(mus).max() * 0.9
st = np.stack([mus, np.roll(mus, 400)], 1)
with wave.open(f'{O}/music2.wav', 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(sr); w.writeframes((st * 32767).astype('<i2').tobytes())

# ---- voice: place each line, duck the music underneath it, mix, mux ----
names = list(cues)
ins = ''.join(f'-i {VO}/{n}.mp3 ' for n in names)
fc = ''.join(f'[{i+2}:a]aformat=sample_rates=44100:channel_layouts=stereo,adelay={int(cues[n]*1000)}|{int(cues[n]*1000)},volume=1.15[v{i}];' for i, n in enumerate(names))
fc += ''.join(f'[v{i}]' for i in range(len(names))) + f'amix=inputs={len(names)}:normalize=0,apad=whole_dur={total}[voice];'
fc += '[voice]asplit=2[vo][sc];[1:a]volume=0.62[m];[m][sc]sidechaincompress=threshold=0.02:ratio=7:attack=15:release=450[duck];'
fc += '[duck][vo]amix=inputs=2:normalize=0,alimiter=limit=0.95,afade=t=in:st=0:d=0.3,afade=t=out:st=' + f'{total-1.2}:d=1.2[a]'
cmd = f'ffmpeg -v error -y -i {O}/video-silent.mp4 -i {O}/music2.wav {ins} -filter_complex "{fc}" -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 192k -t {total} -movflags +faststart {O}/blackjack-duel-demo-3min-voice.mp4'
r = subprocess.run(cmd, shell=True, capture_output=True, text=True)
print(r.stderr[-1500:] or 'muxed')
