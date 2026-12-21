"""Animated slides: kinetic type, staggered reveals, drawn arrows, drifting suits. Recorded in real time as video."""
import asyncio, json, time, random
from playwright.async_api import async_playwright
from slides import SL

DUR = {'title': 4, 'pillars': 15, 'arch': 12, 'demo': 6, 'recap': 8, 'trust': 9, 'end': 5}
FX = """
<style>
.bgfx{position:fixed;inset:0;overflow:hidden;z-index:-1;pointer-events:none}
.bgfx i{position:absolute;font-style:normal;color:#e6b84a;opacity:.08;font-size:var(--s);left:var(--x);top:105%;animation:flt var(--d) linear infinite;animation-delay:var(--dl)}
@keyframes flt{to{transform:translateY(-125vh) rotate(var(--r))}}
.rise{opacity:0;animation:rise .85s cubic-bezier(.2,.8,.2,1) forwards;animation-delay:var(--dl)}
@keyframes rise{from{opacity:0;transform:translateY(46px) scale(.97)}to{opacity:1;transform:none}}
.ch{display:inline-block;opacity:0;animation:ch .7s cubic-bezier(.2,1.5,.4,1) forwards;animation-delay:var(--dl);white-space:pre}
@keyframes ch{from{opacity:0;transform:translateY(70px) rotate(9deg) scale(.5)}to{opacity:1;transform:none}}
.bar{height:6px;width:0;background:linear-gradient(90deg,#e6b84a,#fff3c4,#e6b84a);border-radius:4px;margin:18px 0 6px;animation:bar 1s cubic-bezier(.3,.9,.3,1) forwards;animation-delay:var(--dl);box-shadow:0 0 18px #e6b84a88}
@keyframes bar{to{width:260px}}
.glow{animation:glow 2.4s ease-in-out infinite alternate}
@keyframes glow{from{text-shadow:0 0 0 #e6b84a00}to{text-shadow:0 0 38px #e6b84a88}}
svg path{stroke-dasharray:420;stroke-dashoffset:420;animation:dr 1s ease-out forwards;animation-delay:var(--dl)}
@keyframes dr{to{stroke-dashoffset:0}}
.step,.card,.box{transition:none}
.pulse{animation:rise .85s cubic-bezier(.2,.8,.2,1) forwards, pls 2.2s ease-in-out 1.6s infinite alternate;animation-delay:var(--dl),var(--dl)}
@keyframes pls{to{box-shadow:0 0 28px #e6b84a55;border-color:#e6b84acc}}
.spade{animation:spin 5s ease-in-out infinite alternate}
@keyframes spin{from{transform:rotate(-8deg) scale(.95)}to{transform:rotate(8deg) scale(1.08)}}
</style>
<div class="bgfx" id="bgfx"></div>
<script>
(() => {
  const r = (a, b) => a + Math.random() * (b - a);
  const g = document.getElementById('bgfx');
  for (let i = 0; i < 16; i++) { const e = document.createElement('i'); e.textContent = '♠♥♦♣'[i % 4];
    e.style.cssText = `--s:${r(60,170)}px;--x:${r(0,96)}%;--d:${r(9,16)}s;--dl:-${r(0,14)}s;--r:${r(-90,90)}deg`; g.appendChild(e); }
  let t = 0.15;
  const next = (step) => { const v = t; t = Math.min(t + step, 4.5); return v; };
  document.querySelectorAll('h1').forEach((h) => {
    const txt = h.textContent; h.textContent = ''; h.classList.add('glow');
    [...txt].forEach((c, i) => { const s = document.createElement('span'); s.className = 'ch'; s.textContent = c; s.style.setProperty('--dl', (0.15 + i * 0.045) + 's'); h.appendChild(s); });
    t = 0.15 + txt.length * 0.045 + 0.1;
    const b = document.createElement('div'); b.className = 'bar'; b.style.setProperty('--dl', t + 's'); h.after(b); t += 0.5;
  });
  document.querySelectorAll('h2').forEach((h) => { h.classList.add('rise'); h.style.setProperty('--dl', next(0.35) + 's'); });
  document.querySelectorAll('.sub,.small,body > p,li,.card,.step,.box,.lbl,.arrow').forEach((e) => {
    e.classList.add(e.matches('.card,.step,.box') ? 'pulse' : 'rise'); e.style.setProperty('--dl', next(0.28) + 's');
  });
  let k = 0; document.querySelectorAll('svg path').forEach((p) => { p.style.setProperty('--dl', (1.2 + k++ * 0.35) + 's'); });
})();
</script>
"""

async def main():
    lead = {}
    async with async_playwright() as p:
        b = await p.chromium.launch(channel='chrome')
        for name, d in DUR.items():
            html = SL[name].replace('</body>', FX + '</body>')
            t_ctx = time.time()
            ctx = await b.new_context(viewport={'width': 1920, 'height': 1080}, record_video_dir=f'out/mv-{name}', record_video_size={'width': 1920, 'height': 1080})
            pg = await ctx.new_page()
            await pg.set_content(html)
            lead[name] = time.time() - t_ctx
            await asyncio.sleep(d + 0.4)
            await ctx.close()
            print(name, round(lead[name], 2), flush=True)
        await b.close()
    json.dump(lead, open('out/motion-lead.json', 'w'))
asyncio.run(main())
