# Wagering and escrow (Project 6)

Real SOL (devnet only so far) is held by the `bj-duel` program, never by the server or the AI dealer.

## Money flow

1. `create_game`: the creator escrows `bankroll × lamports_per_chip` into the game's **vault**, a program-owned-by-nobody PDA (`["vault", game_id]`, a plain system account that only the program can sign for). The creator also fixes `house_stake`, which must be at least twice their buy-in.
2. `fund_house`: the named dealer escrows `house_stake`. Nobody can join before this, so a player can see the house is funded before putting money in.
3. `join_game`: the opponent escrows the same buy-in.
4. Play happens on the rollup. In-game chips are the only thing that moves.
5. After `end_game` (commit + undelegate), anyone calls `settle`: each player receives `final_bankroll × lamports_per_chip`, the dealer receives whatever is left (the house's winnings, or what remains of its stake). The status becomes `SETTLED`, so it can't be paid twice. Payees are read from the game account; the caller can't redirect funds.
6. `cancel_game`: before anyone has joined, the creator or the dealer can cancel and everyone gets their deposit back.

Payout rule when the vault is short (players won more than the house stake covers): seat 0 is paid first, then seat 1, each capped by what is left. The house stake is therefore the maximum the players can win *in total beyond the buy-ins* (documented for players to check before joining). Money is conserved in every case (unit-tested for any vault size).

## Stalls

- A player who stops acting is stood automatically by the dealer after 30 s (`timeout_stand`).
- A missing bet, or a dealer who stops committing/revealing, is handled by `abort_stalled`: once the deadline passes, anyone may end the game. The unfinished round is discarded (bets are only debited when a round settles), and `settle` pays the bankrolls as they stood.
- **Dealer bond:** if the game is aborted while the dealer owed a commit or reveal, the house stake is slashed: each player gets their payout plus a quarter of the house stake (half in total), so stalling is never free for the dealer. A stall during *betting* is the players' and carries no slash. Caveat: a dealer that is only slow (more than 30 s late) is slashed too.
- **Session keys:** `set_session(key)` lets a player authorise a throwaway key to bet and act for them in that one game. It cannot move funds: payouts always go to the player's own key. The wallet page sets it in the create/join transaction, so the only wallet popups are create/join and "start match".
- Not covered: if every party disappears *after* delegation and nobody calls `end_game`, funds stay in the vault until someone does. `end_game` requires a finished game, and `abort_stalled` finishes a stalled one, so any party can complete the cycle.

## Verified

- Rust unit tests: payout conservation for any vault size, stall/abort timing, layout.
- Live devnet: `scripts/e2e-er.ts` (full match on a rollup, then `settle`: payouts equal bankrolls × rate, the vault ends at 0, and the total paid equals what went in) and `scripts/e2e-cancel.ts` (refund path; a stranger can't cancel).
- Live devnet: `scripts/e2e-abort.ts` (both players bet, the dealer goes silent; an early abort is rejected, one after the 30 s deadline succeeds; players get 1,500,000 each (buy-in + 25% slash), the dealer keeps 1,000,000, vault at 0). `SESSION=1 scripts/e2e-bot.ts` plays a whole match with unfunded session keys.

## Not built

No frontend wallet connection (Project 7), no SPL token stakes, no fees, no mainnet configuration or audit. Do not use with real money.

## Hole card and private deal (update)

- The dealer's hole card is requested only when needed (up-card A or 10 for the peek, or once the players are done), so it is never in the account while players decide.
- Games created with `private_deal` replace `commit_deck`/`reveal_card` with `start_round`/`deal_card` (anyone may call; the program derives cards from a private TEE seed) and `end_game` also returns the seed account. See `docs/FAIRNESS.md`.
