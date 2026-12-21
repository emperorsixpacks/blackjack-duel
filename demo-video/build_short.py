import json, math, subprocess, glob, os, wave
import numpy as np
O = 'out'
def sh(cmd):
    r = subprocess.run(cmd, shell=True, capture_output=True, text=True)
    if r.returncode: print(r.stderr[-1500:]); raise SystemExit(1)

# ---------- 3-minute cut: source segments (src_start, src_end, speed) ----------
SEG = [(0,31,2.5),(31,47,1.5),(47,62,2),(62,84,2),(84,105,1.2),(105,134,2),(134,262,8),(262,285.2,1.2)]
FAST = (134, 262)
HOLD = 3.5
CAPS_SRC = [
(0.0, "Alice and Bob each connect a Solana wallet through Reown."),
(31.0, "Alice creates a game, and one signature locks her bet in an on-chain vault."),
(47.0, "Bob joins with the game ID, and escrows his own stake."),
(64.0, "The match moves to a rollup in a secure enclave. A random seed lands in a private account, so the cards stay hidden from everyone."),
(85.0, "Alice asks the AI dealer to bet. It only suggests. She has to confirm. The dealer can't touch her money."),
(106.0, "Moves are signed by a session key, so there are no wallet popups."),
(135.0, "Rounds two to five play out the same way, sped up. Every card is derived on-chain from the hidden seed."),
(263.0, "Match over. The rollup commits to Solana, and the vault pays each wallet its chips."),
(273.0, "And now the proof. The seed is published, and both browsers re-derive the last round's cards. They match."),
]
def out_time(t):
    acc = 0.0
    for s0, e0, sp in SEG:
        if t < s0: return acc
        if t <= e0: return acc + (t - s0) / sp
        acc += (e0 - s0) / sp
    return acc
def ass_time(t): h=int(t//3600); m=int(t%3600//60); s=t%60; return f"{h}:{m:02d}:{s:05.2f}"
LIVE = sum((e - s) / sp for s, e, sp in SEG) + HOLD
caps = [(out_time(t), x) for t, x in CAPS_SRC]
ev = []; prev_end = 0
for i, (t, text) in enumerate(caps):
    st = max(t, prev_end); e = st + 1.4 + len(text) / 20
    if i + 1 < len(caps): e = min(max(e, st + 3.0), max(caps[i+1][0], st + 3.0) + 2)
    ev.append((st, min(e, LIVE - 0.5))); prev_end = ev[-1][1]
fs, fe = out_time(FAST[0]), out_time(FAST[1])
ev[6] = (ev[6][0], max(ev[6][1], fe))  # keep the fast-forward caption up for the sped-up stretch
hdr = """[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\nWrapStyle: 0\n\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding\nStyle: Cap,Noto Sans,34,&H00F4EFE2,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,70,70,26,1\nStyle: Chap,Noto Sans,30,&H002A1A0A,&H000000FF,&H004AB8E6,&H004AB8E6,1,0,0,0,100,100,2,0,3,10,0,5,0,0,0,1\nStyle: Ff,Noto Sans,40,&H004AB8E6,&H000000FF,&H00000000,&H00000000,1,0,0,0,100,100,0,0,1,0,0,9,0,40,30,1\n\n[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n"""
ass = hdr + "".join(f"Dialogue: 0,{ass_time(s_)},{ass_time(e_)},Cap,,0,0,0,,{{\\fad(220,220)\\move(960,1062,960,1050,0,220)\\an2}}{t}\n" for (s_, e_), (_, t) in zip(ev, caps))
CHAPS = [(0.0, "LIVE  ·  SOLANA DEVNET"), (8.0, "01  CONNECT WALLETS"), (31.0, "02  ESCROW ON-CHAIN"), (47.0, "03  OPPONENT JOINS"), (62.0, "04  PRIVATE DEAL  ·  TEE + VRF"),
         (84.0, "05  AI DEALER  ·  READ-ONLY"), (106.0, "06  GASLESS PLAY"), (134.0, "07  ROUNDS 2 TO 5"), (262.0, "08  PAYOUT FROM THE VAULT"), (272.5, "09  PROVABLY FAIR  ✔")]
for i, (ts, label) in enumerate(CHAPS):
    cs = out_time(ts); ce = min(out_time(CHAPS[i+1][0]) if i + 1 < len(CHAPS) else LIVE - 0.4, cs + 5.0)
    ass += f"Dialogue: 1,{ass_time(cs)},{ass_time(ce)},Chap,,0,0,0,,{{\\an5\\fad(260,300)\\move(620,8,620,40,0,320)\\fscx70\\fscy70\\t(0,320,\\fscx100\\fscy100)}}\\h{label}\\h\n"
ass += f"Dialogue: 0,{ass_time(fs)},{ass_time(fe)},Ff,,0,0,0,,▶▶ 8x\n"
open(f'{O}/demo.ass', 'w').write(ass)
print('max caption lag', round(max(e0[0] - c[0] for e0, c in zip(ev, caps)), 1), 'live len', round(LIVE, 1))

# ---------- demo clip ----------
A = glob.glob(f'{O}/vid-alice/*.webm')[0]; B = glob.glob(f'{O}/vid-bob/*.webm')[0]
tl = json.load(open(f'{O}/timeline.json')); end = tl['end']
dur_a = float(subprocess.check_output(f'ffprobe -v error -show_entries format=duration -of csv=p=0 {A}', shell=True))
dur_b = float(subprocess.check_output(f'ffprobe -v error -show_entries format=duration -of csv=p=0 {B}', shell=True))
oa, ob = max(0, dur_a - end - 0.2), max(0, dur_b - end - 0.2)
fc = ("[0:v]fps=30,scale=960:980,setsar=1[a];[1:v]fps=30,scale=960:980,setsar=1[b];[a][b]hstack,pad=1920:1080:0:0:color=#06261a,"
      "drawbox=x=958:y=0:w=4:h=980:color=#e6b84a@0.7:t=fill,drawbox=x=0:y=980:w=1920:h=2:color=#e6b84a@0.5:t=fill,format=yuv420p[v]")
sh(f'ffmpeg -v error -y -ss {oa} -i {A} -ss {ob} -i {B} -t {end-0.4} -filter_complex "{fc}" -map "[v]" -c:v libx264 -preset veryfast -crf 17 {O}/stack.mp4')
parts = []
for i, (s0, e0, sp) in enumerate(SEG):
    sh(f'ffmpeg -v error -y -ss {s0} -t {e0-s0} -i {O}/stack.mp4 -vf "setpts=PTS/{sp},fps=30" -an -c:v libx264 -preset veryfast -crf 17 {O}/seg{i}.mp4')
    parts.append(f"file '{os.path.abspath(O)}/seg{i}.mp4'\n")
open(f'{O}/segs.txt', 'w').write(''.join(parts))
sh(f'ffmpeg -v error -y -f concat -safe 0 -i {O}/segs.txt -c copy {O}/live_raw.mp4')
sh(f'ffmpeg -v error -y -i {O}/live_raw.mp4 -vf "tpad=stop_mode=clone:stop_duration={HOLD+1},subtitles={O}/demo.ass,fade=t=in:st=0:d=0.5,fade=t=out:st={LIVE-0.5}:d=0.5,format=yuv420p" -t {LIVE} -c:v libx264 -preset medium -crf 20 {O}/clip-live.mp4')

# ---------- slide clips ----------
SLIDES = [('title',5.2),('pillars',16.5),('arch',11),('demo',5.5)]
OUTRO = [('recap',9),('end',5.8)]
LEAD = json.load(open(f'{O}/motion-lead.json'))
def slide_clip(name, d):
    src = glob.glob(f'{O}/mv-{name}/*.webm')[0]
    sh(f'ffmpeg -v error -y -ss {LEAD[name] + 0.05} -i {src} -t {d} -vf "fps=30,scale=1920:1080,fade=t=in:st=0:d=0.4,fade=t=out:st={d-0.5}:d=0.5,format=yuv420p" -an -c:v libx264 -preset medium -crf 18 {O}/clip-{name}.mp4')
for n, d in SLIDES + OUTRO: slide_clip(n, d)
order = [n for n, _ in SLIDES] + ['demo-live'] + [n for n, _ in OUTRO]
files = [f'{O}/clip-{n}.mp4' for n, _ in SLIDES] + [f'{O}/clip-live.mp4'] + [f'{O}/clip-{n}.mp4' for n, _ in OUTRO]
open(f'{O}/list.txt', 'w').write(''.join(f"file '{os.path.abspath(f)}'\n" for f in files))
sh(f'ffmpeg -v error -y -f concat -safe 0 -i {O}/list.txt -c copy {O}/video-silent.mp4')
total = float(subprocess.check_output(f'ffprobe -v error -show_entries format=duration -of csv=p=0 {O}/video-silent.mp4', shell=True))
print('total', total)

json.dump({'slides': {n: d for n, d in SLIDES + OUTRO}, 'slide_order': [n for n, _ in SLIDES], 'outro_order': [n for n, _ in OUTRO],
           'live_len': LIVE, 'total': total, 'seg': SEG, 'chaps': [(out_time(t), l) for t, l in CHAPS], 'fast': [fs, fe]}, open(f'{O}/timing.json', 'w'))
print('video-silent ready', total)
