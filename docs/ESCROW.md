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
- Known limitation: a dealer that stalls can void a round it is losing. A real deployment needs a dealer bond or a second dealer; not built.
- Not covered: if every party disappears *after* delegation and nobody calls `end_game`, funds stay in the vault until someone does. `end_game` requires a finished game, and `abort_stalled` finishes a stalled one, so any party can complete the cycle.

## Verified

- Rust unit tests: payout conservation for any vault size, stall/abort timing, layout.
- Live devnet: `scripts/e2e-er.ts` (full match on a rollup, then `settle`: payouts equal bankrolls × rate, the vault ends at 0, and the total paid equals what went in) and `scripts/e2e-cancel.ts` (refund path; a stranger can't cancel).
- Live devnet: `scripts/e2e-abort.ts` (both players bet, the dealer goes silent; an early abort is rejected, one after the 30 s deadline succeeds, and everyone is refunded exactly: 1,000,000 / 1,000,000 / 2,000,000 lamports, vault at 0).

## Not built

No frontend wallet connection (Project 7), no SPL token stakes, no fees, no mainnet configuration or audit. Do not use with real money.
