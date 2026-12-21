import asyncio, json
from playwright.async_api import async_playwright

CSS = """
*{box-sizing:border-box;margin:0}
body{width:1920px;height:1080px;overflow:hidden;font-family:'Segoe UI',system-ui,-apple-system,Helvetica,Arial,sans-serif;color:#f4efe2;
 background:radial-gradient(ellipse at 30% 0%,#12704a 0%,#0e5a3b 35%,#0a3f2a 100%);display:flex;flex-direction:column;justify-content:center;padding:90px 140px}
h1{font:700 92px Georgia,serif;color:#e6b84a;letter-spacing:.02em;line-height:1.08}
h2{font:700 66px Georgia,serif;color:#e6b84a;margin-bottom:46px;line-height:1.12}
p{font-size:40px;line-height:1.5;color:#f4efe2;max-width:1500px}
.sub{font-size:44px;color:#9fc4b2;margin-top:34px;line-height:1.4}
.small{font-size:28px;color:#9fc4b2;margin-top:40px;max-width:1500px;line-height:1.5}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:34px}
.card{background:#0006;border:2px solid #e6b84a55;border-radius:22px;padding:34px 38px}
.card h3{font:700 40px Georgia,serif;color:#e6b84a;margin-bottom:12px}
.card p{font-size:29px;line-height:1.45;color:#e9e4d6}
.n{display:inline-block;width:46px;height:46px;border-radius:50%;background:#e6b84a;color:#0a3f2a;font:700 28px system-ui;text-align:center;line-height:46px;margin-right:16px}
ul{list-style:none;padding:0}li{font-size:40px;margin:18px 0;line-height:1.35}
.ok::before{content:'✔  ';color:#5fd38d}.warn::before{content:'!  ';color:#e6b84a;font-weight:700}
.row{display:flex;align-items:stretch;gap:16px;flex-wrap:nowrap}
.step{flex:1;background:#0006;border:2px solid #e6b84a55;border-radius:18px;padding:22px 18px;min-height:250px}
.step b{display:block;font:700 28px Georgia,serif;color:#e6b84a;margin:10px 0 8px}.step span{font-size:23px;color:#e9e4d6;line-height:1.35;display:block}
.arrow{font-size:44px;color:#e6b84a;align-self:center}
.spade{position:absolute;right:120px;top:90px;font-size:130px;color:#e6b84a22}
.box{position:absolute;background:#0007;border:2px solid #e6b84a88;border-radius:18px;padding:20px 26px;font-size:27px;line-height:1.35}
.box b{display:block;font:700 33px Georgia,serif;color:#e6b84a;margin-bottom:6px}
.lbl{position:absolute;font-size:23px;color:#9fc4b2;background:#0a3f2a;padding:2px 10px;border-radius:8px}
"""
def page(body): return f"<html><head><meta charset=utf-8><style>{CSS}</style></head><body>{body}</body></html>"

SL = {}
SL['title'] = page("""<div class=spade>♠</div><h1>Blackjack Duel</h1>
<p class=sub style="font-size:54px;color:#f4efe2;margin-top:30px">Provably fair, two-player blackjack on Solana</p>
<p class=sub>Private on-chain deal · escrowed wagers · MagicBlock rollup · AI dealer that can only talk</p>
<p class=small>Demo walkthrough · Solana devnet</p>""")
SL['problem'] = page("""<h2>The problem with online card games</h2>
<ul><li>Who shuffled the deck, and could the house see it?</li><li>Can the dealer change a card after you bet?</li><li>Where is your money while you play, and who decides the payout?</li></ul>
<p class=sub>Usually the answer is: “trust us”. Blackjack Duel replaces that trust with code you can check.</p>""")
SL['pillars'] = page("""<h2>Four ideas that make it fair</h2><div class=grid>
<div class=card><h3>1 · A deck nobody can see</h3><p>A random seed from MagicBlock VRF lands in a private account inside a TEE. The on-chain program derives every card from it. The seed is published after the match, so anyone can re-check the deal.</p></div>
<div class=card><h3>2 · Money in escrow</h3><p>Buy-ins sit in a vault only the program can move. At the end it pays each wallet its chips. If a dealer stalls, its house stake is slashed.</p></div>
<div class=card><h3>3 · Fast and gasless</h3><p>The match runs on a MagicBlock rollup. A throwaway session key signs bets and moves, so there are no wallet popups mid-game.</p></div>
<div class=card><h3>4 · An AI dealer that can only talk</h3><p>A Groq language model adds commentary and suggests moves. It is read-only: it cannot bet, deal or touch funds, and you confirm everything.</p></div></div>""")
SL['flow'] = page("""<h2>How one match works</h2><div class=row>
<div class=step><span class=n>1</span><b>Create</b><span>Alice escrows her buy-in in the vault</span></div><div class=arrow>›</div>
<div class=step><span class=n>2</span><b>Join</b><span>Bob escrows his. The house stake is already in.</span></div><div class=arrow>›</div>
<div class=step><span class=n>3</span><b>Delegate</b><span>Game moves to the MagicBlock rollup (TEE)</span></div><div class=arrow>›</div>
<div class=step><span class=n>4</span><b>Seed</b><span>VRF writes a hidden seed. The program derives the cards.</span></div><div class=arrow>›</div>
<div class=step><span class=n>5</span><b>Play</b><span>Five rounds of bets, hits and stands, gasless</span></div><div class=arrow>›</div>
<div class=step><span class=n>6</span><b>Settle</b><span>Commit back to Solana. Vault pays each wallet.</span></div><div class=arrow>›</div>
<div class=step><span class=n>7</span><b>Verify</b><span>Seed revealed. Your browser re-derives the cards.</span></div></div>
<p class=small>Chips map to SOL at 1,000 lamports per chip: a 1,000-chip buy-in is 0.001 SOL.</p>""")
SL['arch'] = page("""<h2 style="position:absolute;top:60px;left:140px;margin:0;font-size:58px">Architecture</h2>
<svg width=1920 height=1080 style="position:absolute;left:0;top:0">
<defs><marker id=a viewBox="0 0 10 10" refX=9 refY=5 markerWidth=9 markerHeight=9 orient=auto-start-reverse><path d="M0 0L10 5L0 10z" fill="#e6b84a"/></marker></defs>
<g stroke="#e6b84a" stroke-width=3 fill=none marker-end="url(#a)" marker-start="url(#a)">
<path d="M580 330 L760 330"/><path d="M1180 330 L1330 330"/><path d="M960 510 L960 590"/><path d="M450 510 L450 700 L760 700"/><path d="M1450 510 L1450 590"/></g></svg>
<div class=box style="left:100px;top:230px;width:480px;height:280px"><b>Browser</b>Reown AppKit wallet (Phantom, Solflare, WalletConnect) plus a throwaway session key. Verifies the fairness proof locally.</div>
<div class=box style="left:760px;top:230px;width:420px;height:280px"><b>Solana devnet</b>Programs bj-duel and bj-vrf. Escrow vault, game and seed accounts. Final settlement and payout.</div>
<div class=box style="left:1330px;top:230px;width:450px;height:280px"><b>MagicBlock TEE rollup</b>Runs the live game. The private seed account lives here. Free, fast transactions.</div>
<div class=box style="left:760px;top:600px;width:420px;height:230px"><b>Dealer service (Node)</b>Seats the dealer bot, requests the VRF seed, relays chat. Cannot choose cards or move funds.</div>
<div class=box style="left:1330px;top:600px;width:450px;height:230px"><b>Groq language model</b>Writes the dealer's commentary and suggestions. Read-only.</div>
<div class=lbl style="left:592px;top:290px">sign</div><div class=lbl style="left:1186px;top:268px;font-size:20px">delegate</div><div class=lbl style="left:1190px;top:345px;font-size:20px">commit</div><div class=lbl style="left:975px;top:510px">start · seed</div><div class=lbl style="left:470px;top:640px">/say · /status</div><div class=lbl style="left:1465px;top:510px">text only</div>
<p class=small style="position:absolute;left:140px;top:900px">Money moves only between the escrow vault and the players' wallets, enforced by the program. The 4,000-case rules suite checks the on-chain engine against the TypeScript one.</p>""")
SL['demo'] = page("""<h2>Live demo</h2><p>The real site, Solana devnet, real transactions, two players at one table.</p>
<p class=sub>Alice (left) creates the game. Bob (right) is her opponent.</p>
<p class=small>Recorded with two scripted demo wallets so both seats can be shown at once. They plug into the same Reown connect flow Phantom or Solflare use. Everything else is the production app.</p>""")
SL['recap'] = page("""<h2>What you just saw</h2><ul>
<li class=ok>Wallet connect with Reown AppKit</li><li class=ok>Buy-ins escrowed in an on-chain vault</li><li class=ok>A deck dealt privately by the program from a VRF seed</li>
<li class=ok>Gasless play on a MagicBlock rollup with a session key</li><li class=ok>An AI dealer that comments but cannot act</li>
<li class=ok>Payout from the vault, decided only by on-chain rules</li><li class=ok>The seed revealed and checked in the players' own browsers</li></ul>""")
SL['trust'] = page("""<h2>Honest limits</h2><ul>
<li class=warn>Devnet only, unaudited. Do not use real money.</li>
<li class=warn>The private deal trusts MagicBlock's TEE to keep the seed hidden during play. The operator could in principle read it, and attestation is not verified yet.</li>
<li class=warn>Practice-mode tables live in server memory and are lost on a restart.</li>
<li class=warn>Resume-after-restart works for private-deal games only.</li></ul>
<p class=small>Tested with 104 TypeScript tests, Rust program tests, and live devnet end-to-end runs.</p>""")
SL['end'] = page("""<div class=spade>♠</div><h1>Blackjack Duel</h1>
<p class=sub style="color:#f4efe2;font-size:50px">blackjackduel.vercel.app</p>
<p class=sub>github.com/emperorsixpacks/blackjack-duel</p>
<p class=small>Built with Solana · MagicBlock (VRF, ephemeral rollups, TEE) · Reown AppKit · Groq · Anchor</p>""")

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(channel='chrome')
        pg = await b.new_page(viewport={'width': 1920, 'height': 1080})
        for k, html in SL.items():
            await pg.set_content(html); await pg.wait_for_timeout(300)
            await pg.screenshot(path=f'out/slide-{k}.png')
        await b.close()
if __name__ == '__main__':
    asyncio.run(main())
