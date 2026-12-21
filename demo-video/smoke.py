import json, asyncio, sys
from playwright.async_api import async_playwright
KEY = json.load(open('keys/alice.json'))
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(channel='chrome', headless=True)
        ctx = await b.new_context(viewport={'width':960,'height':1000})
        await ctx.add_init_script(f"window.__DEMO_SECRET={json.dumps(KEY)}; window.__DEMO_NAME='Alice';")
        await ctx.add_init_script(path='nacl-fast.min.js')
        await ctx.add_init_script(path='wallet-inject.js')
        pg = await ctx.new_page()
        pg.on('console', lambda m: print('console', m.type, m.text[:200]) if m.type in ('error',) else None)
        await pg.goto('https://blackjackduel.vercel.app/#wager')
        await pg.wait_for_selector('#connect', timeout=60000)
        await pg.click('#connect')
        await pg.wait_for_timeout(3000)
        await pg.screenshot(path='out/s1.png')
        await b.close()
asyncio.run(main())
