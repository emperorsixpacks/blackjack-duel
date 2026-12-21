import json, math, subprocess, glob, os, wave
import numpy as np
O = 'out'
def sh(cmd):
    r = subprocess.run(cmd, shell=True, capture_output=True, text=True)
    if r.returncode: print(r.stderr[-1500:]); raise SystemExit(1)

# ---------- captions (demo seconds) ----------
C = [
(0.0, "Two players, two browsers, one table: Alice on the left, her opponent Bob on the right. Live site, real devnet transactions."),
(7.5, "Step 1 · Connect a wallet. Reown AppKit supports Phantom, Solflare and any WalletConnect wallet."),
(19.1, "Bob connects his own wallet. Each player signs with their own key; nobody else ever sees it."),
(31.2, "Step 2 · Alice creates a game. One signature escrows 1,000 chips = 0.001 SOL in a vault only the program can move."),
(39.0, "The game is now an on-chain account, with a hidden seed account for the private deal and a throwaway session key."),
(47.0, "Step 3 · Alice shares the game id. Bob pastes it and joins, locking in his own buy-in."),
(61.6, "Both seats are filled. Starting the match hands the game to MagicBlock's rollup for fast, gasless moves."),
(72.0, "The rollup runs in a TEE (a sealed enclave). A VRF random seed lands in an account nobody can read."),
(84.0, "Not the players, not the dealer service. The program derives every card from it, so no one knows the next card."),
(96.0, "Step 4 · Play. The session key signs every move, so there are no wallet popups. Alice asks the AI dealer to bet."),
(106.0, "The AI dealer (a Groq model) only suggests. It cannot bet or move money: Alice must confirm herself."),
(120.0, "Cards are dealt by the program. The dealer's second card stays face-down until the players finish."),
(134.0, "Round one settles on-chain. Both browsers show the same table; the program writes the chip counts."),
(150.0, "The AI dealer comments on each round. It is flavour only: cards, bets and payouts come from the program."),
(166.0, "Each round: bet, then hit, stand, double or split. The house plays by fixed rules enforced on-chain."),
(190.0, "A match is five rounds. Final chips are paid out in SOL, and whoever finishes with more wins the duel."),
(214.0, "Both play against the house, so chips go up or down. The house stake caps what the dealer can lose."),
(234.0, "A silent player is stood after 30 seconds. If the dealer stalls, its stake is slashed."),
(265.0, "Match over. The rollup commits the game back to Solana and the contract pays out of the vault: each wallet gets its chips x 0.000001 SOL, decided only by on-chain rules."),
(277.5, "The proof: the seed is now public. Each browser re-derives the last round's cards from it and checks they match what was dealt."),
(288.0, "The check passed in both browsers: ✔ the deal was fixed by a seed nobody could see or change."),
]
DEMO_END = 297.0
def ass_time(t): h=int(t//3600); m=int(t%3600//60); s=t%60; return f"{h}:{m:02d}:{s:05.2f}"
def build_ass(caps, end):
    ev = []; prev_end = 0
    for i, (t, text) in enumerate(caps):
        start = max(t, prev_end)
        nxt = caps[i+1][0] if i+1 < len(caps) else end
        dur = 1.6 + len(text) / 19
        e = max(start + dur, min(nxt, start + dur + 4)) if i+1 < len(caps) else start + dur
        ev.append((start, e, text)); prev_end = e
    hdr = """[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\nWrapStyle: 0\n\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding\nStyle: Cap,Noto Sans,31,&H00F4EFE2,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,70,70,22,1\n\n[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n"""
    return hdr + "".join(f"Dialogue: 0,{ass_time(s)},{ass_time(e)},Cap,,0,0,0,,{t.replace(chr(10),' ')}\n" for s, e, t in ev), ev

ass, ev = build_ass(C, DEMO_END)
open(f'{O}/demo.ass', 'w').write(ass)
late = max(ev[i][0] - C[i][0] for i in range(len(C))); print('max caption lag (s):', round(late, 1)); [print(round(C[i][0]),'->',round(ev[i][0])) for i in range(len(C)) if ev[i][0]-C[i][0]>3]

# ---------- demo clip ----------
A = glob.glob(f'{O}/vid-alice/*.webm')[0]; B = glob.glob(f'{O}/vid-bob/*.webm')[0]
tl = json.load(open(f'{O}/timeline.json')); end = tl['end']
dur_a = float(subprocess.check_output(f'ffprobe -v error -show_entries format=duration -of csv=p=0 {A}', shell=True))
dur_b = float(subprocess.check_output(f'ffprobe -v error -show_entries format=duration -of csv=p=0 {B}', shell=True))
oa, ob = max(0, dur_a - end - 0.2), max(0, dur_b - end - 0.2)
D = DEMO_END; PAD = D - (end - 0.5)
print('offsets', oa, ob, 'demo len', D)
fc = (f"[0:v]fps=30,scale=960:980,setsar=1[a];[1:v]fps=30,scale=960:980,setsar=1[b];[a][b]hstack,tpad=stop_mode=clone:stop_duration={PAD+1},pad=1920:1080:0:0:color=#06261a,"
      "drawbox=x=958:y=0:w=4:h=980:color=#e6b84a@0.7:t=fill,drawbox=x=0:y=980:w=1920:h=2:color=#e6b84a@0.5:t=fill,"
      f"subtitles={O}/demo.ass,fade=t=in:st=0:d=0.6,fade=t=out:st={D-0.6}:d=0.6,format=yuv420p[v]")
sh(f'ffmpeg -v error -y -ss {oa} -i {A} -ss {ob} -i {B} -t {D} -filter_complex "{fc}" -map "[v]" -c:v libx264 -preset medium -crf 20 {O}/clip-live.mp4')

# ---------- slide clips ----------
SLIDES = [('title',6),('problem',10),('pillars',22),('flow',17),('arch',19),('demo',10)]
OUTRO = [('recap',13),('trust',15),('end',9)]
def slide_clip(name, d):
    sh(f'ffmpeg -v error -y -i {O}/slide-{name}.png -vf "zoompan=z=\'1+0.00022*on\':x=\'iw/2-(iw/zoom/2)\':y=\'ih/2-(ih/zoom/2)\':d={int(d*30)}:s=1920x1080:fps=30,fade=t=in:st=0:d=0.7,fade=t=out:st={d-0.7}:d=0.7,format=yuv420p" -t {d} -c:v libx264 -preset medium -crf 20 {O}/clip-{name}.mp4')
for n, d in SLIDES + OUTRO: slide_clip(n, d)
order = [n for n, _ in SLIDES] + ['demo-live'] + [n for n, _ in OUTRO]
files = [f'{O}/clip-{n}.mp4' for n, _ in SLIDES] + [f'{O}/clip-live.mp4'] + [f'{O}/clip-{n}.mp4' for n, _ in OUTRO]
open(f'{O}/list.txt', 'w').write(''.join(f"file '{os.path.abspath(f)}'\n" for f in files))
sh(f'ffmpeg -v error -y -f concat -safe 0 -i {O}/list.txt -c copy {O}/video-silent.mp4')
total = float(subprocess.check_output(f'ffprobe -v error -show_entries format=duration -of csv=p=0 {O}/video-silent.mp4', shell=True))
print('total', total)

# ---------- music: original ambient pad + soft pluck arpeggio (synthesised, no samples, no voice) ----------
sr = 44100; n = int(total * sr); t = np.arange(n) / sr
def note(f): return 440 * 2 ** ((f - 69) / 12)
chords = [(57,60,64),(53,57,60),(48,52,55),(55,59,62)]  # Am F C G
mus = np.zeros(n)
cl = 8.0
for i in range(int(total / cl) + 1):
    ch = chords[i % 4]; s0 = int(i * cl * sr); L = int(cl * sr)
    seg = np.arange(min(L, n - s0)) / sr
    if len(seg) <= 0: break
    env = np.minimum(1, seg / 2.5) * np.minimum(1, (cl - seg) / 2.5)
    pad = sum(np.sin(2*np.pi*note(m)*seg) + 0.4*np.sin(2*np.pi*note(m)*2*seg + 0.3) + 0.25*np.sin(2*np.pi*note(m+12)*seg*1.002) for m in ch) / 3
    pad += 0.8 * np.sin(2*np.pi*note(ch[0]-12)*seg)
    mus[s0:s0+len(seg)] += pad * env * 0.10
    for k in range(16):                               # gentle arpeggio, every half second
        st = k * 0.5; idx = int((i*cl + st) * sr)
        if idx >= n: break
        m = ch[k % 3] + 12 * (1 if k % 4 == 3 else 0) + 12
        ls = np.arange(int(1.2 * sr)) / sr
        pl = np.sin(2*np.pi*note(m)*ls) * np.exp(-ls * 3.2) * 0.07
        e = min(n, idx + len(pl)); mus[idx:e] += pl[:e - idx]
fade = np.minimum(1, t / 3) * np.minimum(1, (total - t) / 4)
mus = mus * fade
mus = mus / max(1e-6, np.abs(mus).max()) * 0.5
st = np.stack([mus, np.roll(mus, 700)], 1)         # slight stereo width
with wave.open(f'{O}/music.wav', 'wb') as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(sr); w.writeframes((st * 32767).astype('<i2').tobytes())
sh(f'ffmpeg -v error -y -i {O}/video-silent.mp4 -i {O}/music.wav -c:v copy -c:a aac -b:a 192k -shortest -movflags +faststart {O}/blackjack-duel-demo.mp4')
print('OK', total)
