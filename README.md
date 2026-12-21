# Blackjack Duel

Provably fair two-player blackjack on Solana. Buy-ins are escrowed in an on-chain vault, the deck is dealt privately by a program from a VRF seed on a MagicBlock rollup, and an AI dealer (Groq) can comment and suggest but never act. After the match the seed is published and your browser re-derives every card.

- **Play it:** https://blackjackduel.vercel.app (Practice needs no wallet; Wager needs a Solana **devnet** wallet with a little devnet SOL)
- **Dealer service:** https://blackjack-duel-server.onrender.com (`/healthz`, `/info`). The free tier sleeps, so the first load can take about a minute.
- **Network:** Solana devnet only. Unaudited. Not for real money.

## Deployed programs (Solana devnet)

| Program | Address | Role |
| --- | --- | --- |
| `bj-duel` | [`5Q8gcqDsMrWMmS3KqBpL4nu7Fi8EcwFakknhneEkSh8Z`](https://explorer.solana.com/address/5Q8gcqDsMrWMmS3KqBpL4nu7Fi8EcwFakknhneEkSh8Z?cluster=devnet) | Game state, escrow vault PDA, session keys, settlement, dealer bond slashing |
| `bj-vrf` | [`HyqAohhUJbGgCmSzzsxX1HPgipyoqQfjnERyBb5Mhpr3`](https://explorer.solana.com/address/HyqAohhUJbGgCmSzzsxX1HPgipyoqQfjnERyBb5Mhpr3?cluster=devnet) | VRF seed request and callback |

The hosted dealer wallet is `DaG9Get5GuUcaY7kFPS84EwfvB8ycsrstVVTXuGN67E3` (devnet only). The rollup endpoint is `devnet.magicblock.app`.

## Verify on-chain (devnet)

Real transactions from a recorded two-player match (Alice `6YtrqTb7VRJSy8rSQGaVXX2QWQLrN1ZNDFHSsu7xTXeQ`, Bob `HV5ophn55rTrxyu3EQ4G2adeBCT7puGcGUyNjXL9FUKa`):

- [Match moved to the rollup (`DelegateDeal`)](https://explorer.solana.com/tx/2tuMWvzYuFKNUEroSkEDBKmBYVvkaYET4DYSDzXLStWFjkCPRvjKhN2sWj2HCsLFKUGG5sFFx61zSr2VPd4bnVgs?cluster=devnet)
- [Payout from the escrow vault (`Settle`)](https://explorer.solana.com/tx/4wPBuM6MXAKkGEfL8eJEwbkmnmssfcXcHnL4i8fufvoaWCk4ewa5taWtEdzaNEYC9t8dm2UoDaRnUXoMKPfUfQXZ?cluster=devnet)

All activity of the program: [`bj-duel` transactions](https://explorer.solana.com/address/5Q8gcqDsMrWMmS3KqBpL4nu7Fi8EcwFakknhneEkSh8Z?cluster=devnet). In-rollup moves (bets, hits, stands) run on the MagicBlock validator, so they show on its endpoint, not on devnet.

## How it fits together

```
wallet (Reown AppKit) -> bj-duel on Solana (escrow, create/join)
                      -> MagicBlock rollup / TEE (private deal, gasless play via session key)
                      -> settle on Solana (vault pays the final chip counts)
dealer service (Node) -> runs the deal and settle; Groq AI dealer is read-only
```

Fairness details are in [docs/FAIRNESS.md](docs/FAIRNESS.md) and the escrow flow in [docs/ESCROW.md](docs/ESCROW.md).

## Quick start

```
npm install
npm test            # 104 tests
npm run serve       # server (see "One app, two modes" below for env vars)
npm run web         # http://localhost:5173
```

The sections below are the per-project notes, in build order.

---

# Blackjack Engine (Project 1)

Framework-independent, deterministic blackjack in TypeScript. No I/O, no clock, no `Math.random`.

```
npm test          # vitest
npm run typecheck
npm run sim 5000 7   # simulate N rounds with seed S
```

## Determinism boundary

The engine never generates randomness. Callers pass an ordered `deck` (`Card[]`, index 0 dealt first):

```ts
const deck = shuffle(createDeck(), random);            // random: RandomSource — swap for VRF later
let round = startRound({ players: [{ id: 'a', bet: 10, chips: 90 }], deck });
round = applyAction(round, { playerId: 'a', type: 'hit' });
```

Same deck + same actions ⇒ identical `RoundState`, always. All functions return new state.

## Modules

| File | Role |
| --- | --- |
| `cards.ts` | cards, decks, hand evaluation (soft/hard, bust, natural) |
| `random.ts` | `RandomSource` interface, Fisher–Yates `shuffle`, seeded PRNG for tests |
| `rules.ts` | `Rules` (S17/H17, 3:2, DAS, max hands) |
| `round.ts` | one round: `startRound`, `legalActions`, `applyAction`, settlement |
| `match.ts` | N rounds, bankrolls, winner / draw |
| `strategy.ts`, `simulate.ts` | basic-strategy bot and full-match simulation |

## Rules implemented

Dealer peeks on A/10-up; blackjack pays 3:2 (floored); dealer stands soft 17 (configurable);
double on any first two cards; split equal-value cards up to 4 hands; double after split;
split aces get one card each, no re-split; 21 after a split is not a natural.
Not implemented: insurance, surrender.

## Note for later projects

`RoundState.log` and `dealer.cards` contain the hole card. A view layer must redact it
before sending state to clients (Project 2) or to the AI dealer (Project 3).

# Multiplayer server (Project 2)

```
npm run serve            # ws://localhost:8080 (PORT to override)
```

Server-authoritative duel tables (`src/server/`). Clients only send intents; the server validates every one with the engine.

| Client → server | |
| --- | --- |
| `{t:'create', name}` / `{t:'join', code, name}` | take a seat; reply `{t:'joined', code, playerId, token}` |
| `{t:'reconnect', code, token}` | resume a seat after a dropped connection |
| `{t:'bet', amount}` / `{t:'action', action}` | `hit` `stand` `double` `split` |

The server pushes `{t:'state', view}` after every change. `TableView` is per-player and redacted: no shoe, and the hole card is `null` until revealed.

Timers: bet clock (auto minimum bet), turn clock (auto stand), and an abandon clock (a player gone too long forfeits).
A disconnected player is auto-played immediately (min bet / stand) so the table never stalls. If nobody is connected the table pauses.
The deck for each round comes from `newDeck()` on the table options, the seam for VRF in Project 4.

# AI dealer (Project 3)

```
export GROQ_API_KEY=...        # optional; without it the dealer uses canned lines
export GROQ_MODEL=openai/gpt-oss-20b   # optional (default; llama-3.3-70b-versatile is no longer served)
npm run serve
npm run client -- create Ann      # terminal 2
npm run client -- join ABCD Bob   # terminal 3 (type: bet 20 / h / s / d / p, or free text)
```

`src/dealer/` is read-only by design:

- `events.ts` diffs consecutive *spectator* views into facts (so the hole card can't leak).
- `dealer.ts` turns facts into one short in-character line via Groq; on timeout/error/no key it uses canned lines. Output is display-only (`TableView.dealerLine`).
- `intent.ts` maps free text ("hit me", "bet 50", fuzzy phrases via Groq) to a *suggested* bet/action, validated against what is legal right now. The player must still send the real `bet`/`action` message.
- The dealer holds no reference to tables, the engine, or funds.

See [docs/FAIRNESS.md](docs/FAIRNESS.md) for the provably-fair deck protocol (Project 4). The server defaults to the DEV-ONLY `MockVrf` until the MagicBlock source exists.

# On-chain game on a MagicBlock rollup (Project 5)

`chain/programs/bj-duel` is an Anchor program that runs the whole match on-chain, delegated to a MagicBlock Ephemeral Rollup, then commits and undelegates back to Solana.

- `chain/crates/bj-engine` is a fixed-size Rust port of the TS round engine with *resumable draws* (`needs_card` / `supply`). 4,000 random rounds generated by the TS engine replay identically in Rust (`cargo test -p bj-engine`).
- Hidden cards: each round the dealer commits one Merkle root over 52 per-card hashes (`sha256(card ‖ game ‖ round ‖ index ‖ card ‖ salt)`; 52 raw hashes would not fit in one transaction). Each reveal carries `(card, salt, 6-hash proof)` and the program rejects anything that doesn't open the root at that position. The dealer cannot swap a card after committing, and it cannot touch bets, actions or balances. A stalled player is stood by `timeout_stand`.
- TS side: `src/chain/duel.ts` (instruction builders, account decoder), `src/chain/duel-dealer.ts` (`nextDealerMove`, a pure function of on-chain state).
- Tests: `cargo test` in `chain/` (host tests incl. TS-shared vectors and a Rust-generated account fixture) and `npx vitest run`.
- Live check on devnet: `BJ_VRF_PROGRAM_ID=HyqAohhUJbGgCmSzzsxX1HPgipyoqQfjnERyBb5Mhpr3 SOLANA_KEYPAIR=~/.config/solana/bj-devnet.json npx tsx scripts/e2e-er.ts`. It plays a 3-round match on `devnet.magicblock.app` (41 rollup transactions, ~90 s), undelegates, and compares the final bankrolls to a TS engine replay of the same decks and actions. Last run: PASS (1010 / 1020).

Not yet wired: the WebSocket server (Project 2) still runs its own authoritative `Table`; routing it through this program is part of Projects 6/7. If you upgrade the program, the rollup may keep running the old binary for a while (a run right after an upgrade failed with `AccountDidNotDeserialize`; a minute later it passed).

# Wagering and escrow (Project 6)

Players' buy-ins and the dealer's house stake are escrowed in a vault PDA owned by the `bj-duel` program; payouts are computed from the final on-chain bankrolls by a permissionless `settle`. See [docs/ESCROW.md](docs/ESCROW.md) for the flow, stall handling and limits. Live checks: `scripts/e2e-er.ts` (match + settle), `scripts/e2e-cancel.ts` (refund) and `scripts/e2e-abort.ts` (stalled dealer).

# One app, two modes (Project 7)

```
BJ_VRF_PROGRAM_ID=HyqAohhUJbGgCmSzzsxX1HPgipyoqQfjnERyBb5Mhpr3 SOLANA_KEYPAIR=~/.config/solana/bj-devnet.json GROQ_API_KEY=... npm run serve
npm run web        # http://localhost:5173  (#practice | #wager)
npm run web:build  # static bundle in dist-web/
```

`npm run serve` starts the WebSocket table and, when `BJ_VRF_PROGRAM_ID` and a dealer key (`SOLANA_KEYPAIR` path or `SOLANA_KEYPAIR_JSON`) are set, the on-chain dealer service, both on one port (`PORT`, default 8080). The page has two tabs that share one look, one AI dealer and one fairness panel:

- **Practice**: two players, free chips, no wallet. Server-authoritative table (Projects 1-4). Provably fair deck, re-verified in the browser at the end.
- **Wager**: wallet-signed escrow and play on a MagicBlock rollup (Projects 5-6). Create/join with a wallet, a throwaway session key plays bets and actions (2 wallet popups per match), the vault pays out at the end. The same Groq dealer comments on the on-chain game (`src/chain/watcher.ts`, read-only: it only sees a spectator view built from public chain state) and the same "talk to the dealer" box works (suggestions need a button press).

Without a VRF program configured, only Practice is live and it uses the DEV-ONLY `MockVrf`.

## On-chain pieces

- `src/chain/dealer-bot.ts` runs one game's dealer end to end: VRF-derived deck, commit/reveal, stand for stalled players, abort stalls, `end_game`, `settle`.
- `src/chain/service.ts` is the HTTP wrapper (`/info`, `/fund`, `/start`, `/status/:id`, `/say`) with caps on house stake and concurrent games; `scripts/dealer-service.ts` runs it standalone.
- Live checks on devnet: `scripts/e2e-bot.ts` (bot; `SESSION=1` plays with session keys; also asserts the hole card never appears in the account while players act), `scripts/e2e-service.ts` (HTTP service), `scripts/e2e-er.ts` (match + settle, replayed against the TS engine), `scripts/e2e-cancel.ts`, `scripts/e2e-abort.ts`. The unified page was driven in a browser with a mock wallet through a full Practice match and a full Wager match, including the AI dealer and the fairness check.
- **The dealer's hole card is not stored on-chain until it is needed** (the peek on an ace/ten, or when the players are done). Before this change a player could read it from the account.
- Not tested: a real wallet extension (Phantom), mobile, other browsers.

## Deploying (devnet demo)

Server on Render (`render.yaml`), web on Vercel (`vercel.json`). See `.env.example` for every variable.

1. Make a **new devnet-only keypair** for the dealer (`solana-keygen new --no-bip39-passphrase -o dealer.json`), airdrop/transfer a few devnet SOL, and paste the JSON array into Render's `SOLANA_KEYPAIR_JSON` secret.
2. Deploy `render.yaml` (paid instance: it must not sleep). Set `GROQ_API_KEY` (a rotated key) and `ALLOWED_ORIGIN` to the Vercel URL.
3. On Vercel set `VITE_WS_URL=wss://<render-host>`, `VITE_SERVICE_URL=https://<render-host>`, and `VITE_WC_PROJECT_ID` (create a project at dashboard.reown.com and add the Vercel domain to its allowed list).
4. Open the site, connect a devnet wallet, create a game.

Limits to know: devnet only, unaudited; the service funds the house stake from the dealer wallet (capped per game, 6 funded games per IP per hour, 10 concurrent); with `DATABASE_URL` set (Postgres) a restart resumes running on-chain games (tested live); without it a restart mid-game stalls it and slashes the dealer's stake. Practice tables are in memory and are lost on restart; TEE attestation is not verified yet.
