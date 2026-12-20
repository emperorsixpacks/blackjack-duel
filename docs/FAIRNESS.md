# Provably fair decks (Project 4)

## Protocol

1. **Commit.** At table creation the server picks a random 32-byte `secret` and publishes
   `commitment = SHA256("bjduel/commit/v1" ‖ secret ‖ matchId)`.
2. **Randomness.** The server requests VRF randomness with `caller_seed = commitment`, so the VRF result is
   bound to this match. The value is fixed by the oracle and unknowable to the server beforehand.
3. **Derive.** `seed = SHA256("bjduel/seed/v1" ‖ vrf ‖ secret)`; the deck for round *i* is a Fisher–Yates shuffle
   driven by a SHA-256 counter stream of `SHA256("bjduel/deck/v1" ‖ seed ‖ u32be(i))` (rejection sampling, no
   modulo bias). Full spec and known-answer vectors: `src/fair/derive.ts`, `test/fair.test.ts`.
4. **Play.** The engine deals from the derived deck. The server records every bet and action (including
   automatic ones from timeouts).
5. **Reveal.** When the match ends (complete, forfeit or abort) the secret is published. `Transcript`
   (`{t:'transcript'}` over the socket) lets anyone call `verifyTranscript`, which checks
   secret↔commitment, recomputes every deck, and replays all actions through the engine, comparing each round result
   and the final bankrolls.

## What this guarantees
- **No deck bias by the server:** the secret is fixed before the VRF value exists; the VRF value is fixed before
  the server can see it. Neither can be chosen after the other.
- **No deck bias by the oracle alone:** the oracle never learns the secret.
- **Tamper-evident results:** any changed bet, action, result or bankroll fails replay.

## What it does NOT guarantee (be honest in the demo)
- **The server sees the deck** (it needs it to deal), so a malicious server could leak the hole card or future
  cards to a player in real time. Fixing this needs a TEE (MagicBlock offers private/TEE rollups — verify current
  docs before relying on it) or mental-poker/MPC. Out of scope for the hackathon build.
- **Withholding:** a server that dislikes the outcome can stop. Mitigation is on the wager side (Project 6): an
  aborted/forfeited match refunds or follows the escrow rules.
- **`MockVrf` is dev only.** It is not verifiable. `vrf.ref` must point at an on-chain result a verifier can read.

## MagicBlock VRF integration

**Resolved SDK question.** The current quickstart uses `ephemeral-rollups-sdk` with features `anchor,vrf`
(it re-exports `ephemeral-vrf-sdk`). Pin `=0.18.2`: the docs warn 0.20 breaks the `#[vrf]` macro and needs v2
endpoints. `create_request_scoped_randomness_ix` (used in MagicBlock's example repo, which is still on 0.16.2)
was removed in 0.17; use `create_request_randomness_ix_const(params, PROGRAM_IDENTITY)`.
`ephemeral-vrf-sdk` as a separate dependency is not needed.

**On-chain program** (`chain/programs/bj-vrf`):
- `request_randomness(commitment)` creates PDA `["match", commitment]` and requests randomness with
  `caller_seed = commitment`, restricted to MagicBlock's default base-layer queues.
- `callback_randomness(randomness)` is callable only by the VRF program through the identity scoped to this
  program (enforced by `#[vrf_callback]`); it writes the 32 bytes once and refuses a second write.
- The PDA also records the requester, so a verifier can check who asked.

**Server side** (`src/chain/onchain-vrf.ts`): `OnChainVrf` is a `RandomnessSource` that sends the request,
polls the PDA, and returns `ref = solana:<pda>:<signature>`. `verifyVrfOnChain(transcript, client, programId)`
closes the gap `verifyTranscript` leaves: it checks the transcript's VRF value equals what the chain holds.
Enable with `BJ_VRF_PROGRAM_ID` + `SOLANA_KEYPAIR` in `npm run serve`.

**Verified so far:** the program type-checks, its host unit tests pass (`cd chain && cargo test`), it builds for
the Solana BPF target (`cargo build-sbf --manifest-path programs/bj-vrf/Cargo.toml`, 145 KB), the program id is
synced (`HyqAohhUJbGgCmSzzsxX1HPgipyoqQfjnERyBb5Mhpr3`, keypair in `chain/target/deploy/`, git-ignored), the IDL is
generated (`src/chain/bj_vrf.idl.json`, via `cargo test --features idl-build`), and the TS client is tested against
fakes. Anchor CLI is not needed.

**Verified on devnet (2026-12-20):** the program is deployed (`HyqAohhUJbGgCmSzzsxX1HPgipyoqQfjnERyBb5Mhpr3`), the
oracle fulfilled a request in about 2.4 s (`npm run` equivalent: `scripts/vrf-smoke.ts`), and a full 3-round duel
through the server (`scripts/e2e-devnet.ts`) produced a transcript that passes both `verifyTranscript` (replay) and
`verifyVrfOnChain`. The hand-resolved account list was correct on the first real transaction.
Remaining gap: devnet only, mainnet untested; the server can still see the deck (see above).

### Deploying to devnet
```
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
solana program deploy chain/target/deploy/bj_vrf.so --program-id chain/target/deploy/bj_vrf-keypair.json \
  --url devnet -k ~/.config/solana/bj-devnet.json        # needs ~2 devnet SOL
BJ_VRF_PROGRAM_ID=HyqAohhUJbGgCmSzzsxX1HPgipyoqQfjnERyBb5Mhpr3 SOLANA_KEYPAIR=~/.config/solana/bj-devnet.json npm run serve
```
Always pass `--url devnet`: the default Solana CLI config on this machine points at mainnet-beta.
Note the lib resolves to anchor-lang 1.2.x while MagicBlock's docs list Anchor CLI 1.0.2.

## On-chain play (Project 5)

The deck is still derived as above (VRF + committed server secret). On-chain, `bj-duel` never sees the deck: the dealer publishes a Merkle root of 52 per-card commitments at the start of each round and reveals cards one by one with salt and proof. The salts come from `FairSession.saltFor`, so anyone who gets the final secret can recompute every card, salt and root and check them against the transactions. Same limitation as before: the dealer process knows the deck while it plays, so it could stall or leak, but not change a card or an outcome.

## Private deal: the dealer service never sees the deck (TEE)

On-chain games created with `private_deal` (the Wager tab's default, on MagicBlock's TEE validator) have no dealer commit/reveal at all.

1. `create_game(private_deal)` + `init_deal` create a seed account `["deal", game_id]`. `delegate_deal` hands it to the same TEE validator as the game.
2. `make_private` gives it a permission that is private with no members: no wallet can read it, including the dealer service and both players.
3. Only then does `request_seed` ask the VRF oracle for randomness (the program refuses unless the permission exists, so there is no window where the seed is readable). The oracle's callback writes the seed into the private account.
4. `start_round` and `deal_card` are callable by anyone. The program derives the deck (`private_deck` in `game.rs`: Fisher–Yates driven by SHA-256 over `seed ‖ game_id ‖ round`) and writes only the card the rules call for into the public game account. The hole card is still only dealt when needed (peek, or the players are done).
5. `end_game` commits and undelegates the game and the seed together. The seed is then public on the base layer, and anyone can recompute every round's deck (`privateDeck` in TS, tested against a Rust vector) and compare it with the cards dealt. The page does this check for the last round; `scripts/e2e-private.ts` does it live.

Live results (devnet, TEE): a full match played with the dealer bot holding no secrets; a read of the seed account by the dealer and by both players returned nothing during play; after the match the revealed seed matched the dealt cards. The Wager tab in a browser played a 5-round match through it and settled.

**What this trusts.** The dealer service is no longer a party that can see the deck. In its place you trust MagicBlock's TEE validator to keep the account private and to run the program honestly. Attestation of the validator (`verifyTeeRpcIntegrity` in the SDK) is not checked by this code yet. The TEE operator could in principle read the seed. The committed-deck mode (dealer commits a Merkle root of salted cards) still exists for non-TEE rollups, where the dealer service does know the deck.

Other limits: the seed is per game, not per round, so it is public only after the last round. A stall in starting a round or dealing a card is still charged to the dealer (the dealer key is expected to push the game along, though anyone can). Auth tokens for the TEE are per key and expire; the service does not refresh them yet.
