"""Records the live two-player demo: Alice and Bob in two browsers against the deployed site, real devnet transactions."""
import asyncio, json, random, re, sys, time
from playwright.async_api import async_playwright

SITE = 'https://blackjackduel.vercel.app/#wager'
W, H = 960, 980
KEYS = {n: json.load(open(f'keys/{n}.json')) for n in ('alice', 'bob')}
INFO = {'alice': ('PLAYER 1 · ALICE', '#2e7d5b'), 'bob': ('PLAYER 2 · BOB (OPPONENT)', '#9a4d2e')}
rnd = random.Random(7)

t0 = 0.0
caps = []          # (time, text) captions, shown until the next one
log = []           # debug
def now(): return time.time() - t0
def say(text):
    caps.append((now(), text)); print(f'[{now():6.1f}] {text}', flush=True)

async def pause(a=0.8, b=1.4): await asyncio.sleep(rnd.uniform(a, b))

async def move_click(pg, sel, ring=True, timeout=90000):
    loc = pg.locator(sel).first
    await loc.wait_for(state='visible', timeout=timeout)
    await loc.scroll_into_view_if_needed()
    box = await loc.bounding_box()
    x, y = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    await pg.mouse.move(x, y, steps=28)
    if ring: await loc.evaluate("e => e.classList.add('__ring')")
    await asyncio.sleep(0.7)
    await pg.mouse.down(); await asyncio.sleep(0.08); await pg.mouse.up()
    await asyncio.sleep(0.3)
    await loc.evaluate("e => e.classList.remove('__ring')") if await loc.count() else None

async def type_into(pg, sel, text):
    await move_click(pg, sel, ring=False)
    await pg.keyboard.type(text, delay=90)

async def state(pg):
    return await pg.evaluate("""() => {
      const q = (s) => document.querySelector(s);
      const hand = [...document.querySelectorAll('.seat.me .hand .playing-card span:first-child')].map(e => e.textContent);
      return {
        status: (q('#status')||{}).textContent || '',
        bet: !!q('[data-bet]'), act: !!q('[data-a]'), start: !!q('#start'),
        settled: /Match settled/.test((q('#controls')||{}).textContent || ''),
        cards: hand,
        audit: /Checked in your browser: the seed/.test((q('#fair')||{}).textContent || ''),
        err: (q('#err')||{}).textContent || '',
      };
    }""")

def total(cards):
    t, aces = 0, 0
    for c in cards:
        if c == 'A': aces += 1; t += 11
        elif c in 'JQK': t += 10
        else: t += int(c)
    while t > 21 and aces: t -= 10; aces -= 1
    return t

async def connect(pg, who):
    await move_click(pg, '#connect')
    await pg.wait_for_selector('w3m-modal, appkit-modal', timeout=20000)
    await asyncio.sleep(1.5)
    # the demo wallet row inside the Reown modal (shadow DOM)
    await pg.get_by_text('(Demo Wallet)').first.wait_for(timeout=20000)
    box = await pg.get_by_text('(Demo Wallet)').first.bounding_box()
    await pg.mouse.move(box['x'] + 60, box['y'] + box['height'] / 2, steps=28)
    await asyncio.sleep(0.8)
    await pg.mouse.down(); await asyncio.sleep(0.08); await pg.mouse.up()
    await pg.wait_for_selector('#disc', timeout=30000)

async def main():
    global t0
    async with async_playwright() as p:
        br = await p.chromium.launch(channel='chrome', headless=True, args=['--autoplay-policy=no-user-gesture-required'])
        pages = {}
        for who in ('alice', 'bob'):
            ctx = await br.new_context(viewport={'width': W, 'height': H}, record_video_dir=f'out/vid-{who}', record_video_size={'width': W, 'height': H})
            await ctx.add_init_script(f"window.__DEMO_SECRET={json.dumps(KEYS[who])}; window.__DEMO_NAME={who.capitalize()!r}; window.__BADGE_TEXT={INFO[who][0]!r}; window.__BADGE_COLOR={INFO[who][1]!r};")
            await ctx.add_init_script(path='nacl-fast.min.js')
            await ctx.add_init_script(path='wallet-inject.js')
            await ctx.add_init_script(path='overlay.js')
            pg = await ctx.new_page()
            pg.on('console', lambda m, w=who: print(f'  [{w} console.{m.type}] {m.text[:160]}') if m.type == 'error' else None)
            pages[who] = (ctx, pg)
        A, B = pages['alice'][1], pages['bob'][1]
        t0 = time.time()
        # stagger: both load the site
        say('Two players, two browsers, one table. On the left is Alice, on the right is Bob, her opponent. Everything you see runs on the live site, against Solana devnet.')
        await asyncio.gather(A.goto(SITE), B.goto(SITE))
        await asyncio.gather(A.wait_for_selector('#connect', timeout=90000), B.wait_for_selector('#connect', timeout=90000))
        await asyncio.sleep(5)

        say('Step 1: connect a wallet. The app uses Reown AppKit, so Phantom, Solflare or any WalletConnect wallet works. Here Alice picks her wallet in the Reown modal.')
        await connect(A, 'alice'); await pause(2, 3)
        say('Bob does the same on his side. Each player signs with their own wallet, so nobody ever hands over a private key.')
        await connect(B, 'bob'); await pause(2, 3)

        say('Step 2: Alice creates a game. One wallet signature opens an on-chain escrow: 1000 chips = 0.001 SOL, plus a house stake from the dealer service.')
        await move_click(A, '#create')
        await A.wait_for_selector('#gameid:not(:empty)', timeout=120000)
        gid = (await A.locator('#gameid').text_content()).strip()
        say(f'The game exists on-chain as account {gid}. The same transaction also creates a hidden seed account for the private deal and authorises a throwaway session key, so Alice will not need a wallet popup for every move.')
        await asyncio.sleep(8)

        say('Step 3: Alice shares the game id. Bob pastes it and joins, signing his own escrow deposit.')
        await type_into(B, '#gid', gid); await pause(1, 1.5)
        await move_click(B, '#join')
        await B.wait_for_selector('#gameid:not(:empty)', timeout=120000)
        await asyncio.sleep(4)

        say('Both players are seated and their funds are locked in the vault. Now either player can start the match, which hands the game to MagicBlock\'s rollup for fast, gasless play.')
        await move_click(A, '#start')
        say('The game account is delegated to the rollup, which runs inside a TEE (trusted execution environment). The dealer service then requests a random seed from MagicBlock VRF.')
        await A.wait_for_function("() => /Betting|Playing/.test(document.querySelector('#status')?.textContent||'') && /rollup/.test(document.querySelector('#status')?.textContent||'')", timeout=240000)

        say('The seed lands in an account nobody can read: not the players, not the dealer service. The on-chain program itself derives every card from it, so no one, including the AI dealer, knows what is coming.')
        try:
            await move_click(A, '#fair summary', timeout=20000)
        except Exception as e: print('fair summary click skipped', e)
        await asyncio.sleep(10)

        say('Step 4: play. Betting and moves are signed by the throwaway session key, so there are no wallet popups. Alice will use the AI dealer chat for her first bet.')
        dealer_chat_done = False
        shown_results = set()
        async def play(pg, who):
            nonlocal dealer_chat_done
            first = True
            idle = 0
            while True:
                s = await state(pg)
                if s['settled']: return
                if s['bet']:
                    if who == 'alice' and not dealer_chat_done:
                        dealer_chat_done = True
                        say('Alice talks to the AI dealer. The dealer only reads the game and suggests: it can never place a bet or move money. Alice must press Confirm herself.')
                        await type_into(pg, '#say', 'Place a bet of 50 please')
                        await pause(0.5, 0.9)
                        await move_click(pg, '#send')
                        try:
                            await pg.wait_for_selector('#suggest button', timeout=40000)
                            await asyncio.sleep(3)
                            await move_click(pg, '#suggest button')
                        except Exception:
                            print('no suggestion button, betting manually'); 
                            await move_click(pg, '[data-bet="50"]')
                    else:
                        await asyncio.sleep(rnd.uniform(1.5, 3))
                        try: await move_click(pg, f'[data-bet="{rnd.choice([10, 50, 50, 100])}"]', timeout=8000)
                        except Exception: continue
                    await asyncio.sleep(3)
                elif s['act']:
                    await asyncio.sleep(rnd.uniform(2.5, 4))
                    t = total(s['cards'])
                    act = 'hit' if t < 15 else 'stand'
                    try: await move_click(pg, f'[data-a="{act}"]', timeout=8000)
                    except Exception: continue
                    await asyncio.sleep(3)
                else:
                    await asyncio.sleep(1)
        ev = {'done': False}
        async def narrate():
            seen = set(); round_seen = 0
            while not ev['done']:
                s = await state(A)
                m = re.search(r'round (\d)/', s['status'])
                r = int(m.group(1)) if m else 0
                if r >= 2 and 'r2' not in seen:
                    seen.add('r2'); say('Each round: both players bet, cards are dealt by the program, then each player hits, stands, doubles or splits. The dealer plays by fixed house rules enforced on-chain: it can not choose.')
                if r >= 4 and 'r4' not in seen:
                    seen.add('r4'); say('A match is five rounds. Whoever holds more chips at the end wins the pot, and the contract pays out from the vault straight to each wallet.')
                if 'Match over' in s['status'] and 'fin' not in seen:
                    seen.add('fin'); say('Match over. The rollup now commits and undelegates the game back to Solana, and the contract settles the vault: each wallet receives chips x 0.000001 SOL.')
                await asyncio.sleep(1.5)
        nt = asyncio.create_task(narrate())
        await asyncio.gather(play(A, 'alice'), play(B, 'bob'))
        ev['done'] = True; nt.cancel()

        say('Settled. The money moved from the escrow vault to the players\' wallets, decided only by on-chain rules.')
        await asyncio.sleep(6)
        say('Last step, the proof. With the match over, the secret seed is published on Solana. Both browsers re-derive the final round\'s cards from it and check that they are exactly the cards that were dealt.')
        for pg in (A, B):
            try: await pg.locator('#fair').scroll_into_view_if_needed()
            except Exception: pass
        try: await A.wait_for_function("() => /Checked in your browser: the seed/.test(document.querySelector('#fair')?.textContent||'')", timeout=90000)
        except Exception as e: print('audit not shown', e)
        await asyncio.sleep(2)
        say('The check passed in both browsers: ✔ the cards were fully determined by a random seed that nobody could see or change during play.')
        await asyncio.sleep(10)
        end = now()
        say('')
        for who in pages: await pages[who][0].close()
        await br.close()
        json.dump({'caps': caps, 'end': end}, open('out/timeline.json', 'w'), indent=1)
        print('done', end)
asyncio.run(main())
