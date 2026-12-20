//! Pure game logic for one duel, independent of Anchor so it can be unit-tested on the host.
use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;
use bj_engine::{EngineError, Round, DECK, HOLE, HOLE_INDEX, PLAYERS, STAND};

/// `Round` stored as 8-byte words so the account type needs no foreign types (keeps IDL generation simple).
pub const ROUND_WORDS: usize = core::mem::size_of::<Round>() / 8;

pub const WAITING: u8 = 0; // created, second player not seated
pub const BETTING: u8 = 1;
pub const AWAIT_DECK: u8 = 2; // both bets in; dealer must commit this round's deck
pub const IN_ROUND: u8 = 3;
pub const FINISHED: u8 = 4;
/// Payouts have been made on the base layer; terminal.
pub const SETTLED: u8 = 5;
/// Seconds players get to bet after a round / after joining (generous for the first round).
pub const BET_SECS: i64 = 120;
pub const FIRST_BET_SECS: i64 = 600;

/// Plain `Result` (Anchor's prelude shadows it with a one-parameter alias).
type R<T> = core::result::Result<T, GameError>;

pub const TURN_SECS: i64 = 30;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GameError {
    WrongStatus,
    NotAPlayer,
    BetOutOfRange,
    AlreadyBet,
    BadCardProof,
    NoCardNeeded,
    NotYetTimedOut,
    Engine(EngineError),
}

impl From<EngineError> for GameError {
    fn from(e: EngineError) -> Self {
        GameError::Engine(e)
    }
}

/// Commitment to one card of one round's deck. The dealer publishes 52 of these before dealing and may
/// only ever reveal the matching (card, salt) for each position.
fn bytemuck_cast_ref(w: &[u64; ROUND_WORDS]) -> &Round {
    bytemuck::cast_ref(w)
}

fn bytemuck_cast_mut(w: &mut [u64; ROUND_WORDS]) -> &mut Round {
    bytemuck::cast_mut(w)
}

pub fn card_commitment(game_id: u64, round: u16, index: u8, card: u8, salt: &[u8; 32]) -> [u8; 32] {
    hashv(&[b"bjduel/card/v1", &game_id.to_le_bytes(), &round.to_le_bytes(), &[index], &[card], salt]).to_bytes()
}

pub const TREE_DEPTH: usize = 6; // 64 leaves >= 52 cards

fn node(l: &[u8; 32], r: &[u8; 32]) -> [u8; 32] {
    hashv(&[b"bjduel/node/v1", l, r]).to_bytes()
}

/// Root of the commitment tree for a deck's 52 leaf commitments. Used by the dealer (off-chain) and tests.
pub fn merkle_root(leaves: &[[u8; 32]]) -> [u8; 32] {
    let mut level: Vec<[u8; 32]> = (0..1 << TREE_DEPTH).map(|i| leaves.get(i).copied().unwrap_or([0; 32])).collect();
    while level.len() > 1 {
        level = level.chunks(2).map(|c| node(&c[0], &c[1])).collect();
    }
    level[0]
}

/// Sibling hashes from leaf `index` up to the root.
pub fn merkle_proof(leaves: &[[u8; 32]], index: usize) -> Vec<[u8; 32]> {
    let mut level: Vec<[u8; 32]> = (0..1 << TREE_DEPTH).map(|i| leaves.get(i).copied().unwrap_or([0; 32])).collect();
    let (mut idx, mut proof) = (index, Vec::new());
    while level.len() > 1 {
        proof.push(level[idx ^ 1]);
        level = level.chunks(2).map(|c| node(&c[0], &c[1])).collect();
        idx /= 2;
    }
    proof
}

pub fn verify_merkle(root: &[u8; 32], leaf: [u8; 32], index: usize, proof: &[[u8; 32]]) -> bool {
    if proof.len() != TREE_DEPTH || index >= 1 << TREE_DEPTH {
        return false;
    }
    let mut h = leaf;
    for (i, sib) in proof.iter().enumerate() {
        h = if (index >> i) & 1 == 0 { node(&h, sib) } else { node(sib, &h) };
    }
    &h == root
}

/// The round's deck, derived from the private seed: a Fisher–Yates shuffle driven by SHA-256.
/// `base = sha256("bjduel/deck/v1" ‖ seed ‖ game_id u64 LE ‖ round u16 LE)`; for i = 51 down to 1,
/// `j = u64_le(sha256(base ‖ i)[0..8]) % (i + 1)` and cards i and j swap. Cards are 0..51 in the engine's encoding.
pub fn private_deck(seed: &[u8; 32], game_id: u64, round: u16) -> [u8; DECK] {
    let base = hashv(&[b"bjduel/deck/v1".as_slice(), seed, &game_id.to_le_bytes(), &round.to_le_bytes()]).to_bytes();
    let mut deck = [0u8; DECK];
    for (i, c) in deck.iter_mut().enumerate() {
        *c = i as u8;
    }
    for i in (1..DECK).rev() {
        let h = hashv(&[base.as_slice(), &[i as u8]]).to_bytes();
        let j = (u64::from_le_bytes(h[..8].try_into().unwrap()) % (i as u64 + 1)) as usize;
        deck.swap(i, j);
    }
    deck
}

#[account(zero_copy)]
pub struct Game {
    pub players: [Pubkey; PLAYERS],
    pub dealer: Pubkey,
    /// Merkle root over the round's 52 per-card commitments (64 leaves, zero-padded).
    pub deck_root: [u8; 32],
    pub round_raw: [u64; ROUND_WORDS],
    pub bankrolls: [u64; PLAYERS],
    pub bets: [u64; PLAYERS],
    pub min_bet: u64,
    pub max_bet: u64,
    pub turn_deadline: i64,
    pub game_id: u64,
    pub rounds_played: u16,
    pub max_rounds: u16,
    pub next_card: u8,
    pub status: u8,
    pub bet_placed: [u8; PLAYERS],
    pub house_funded: u8,
    pub _pad0: [u8; 7],
    /// Lamports per in-game chip (escrow rate).
    pub lamports_per_chip: u64,
    /// Lamports the dealer put up to cover player winnings.
    pub house_stake: u64,
    /// Optional throwaway keys that may bet and act for each player in this game (and nothing else).
    pub session_keys: [Pubkey; PLAYERS],
    /// Set when the game was aborted while the dealer owed a move: the house stake is slashed.
    pub dealer_stalled: u8,
    pub bump: u8,
    /// 1 = cards are derived inside the program from a private VRF seed; the dealer never sees the deck.
    pub private_deal: u8,
    pub _pad: [u8; 5],
}

impl Game {
    /// Deck position the dealer must reveal next: the hole card when asked for, otherwise the next in order.
    pub fn card_index(&self) -> u8 {
        if self.round().stage == HOLE { HOLE_INDEX } else { self.next_card }
    }

    pub fn round(&self) -> &Round {
        bytemuck_cast_ref(&self.round_raw)
    }

    pub fn round_mut(&mut self) -> &mut Round {
        bytemuck_cast_mut(&mut self.round_raw)
    }

    /// Seat of a signer that may *play*: the player's own key, or the session key they authorised.
    pub fn seat_for_play(&self, key: &Pubkey) -> R<usize> {
        let zero = Pubkey::default();
        (0..PLAYERS)
            .find(|&i| self.players[i] == *key || (self.session_keys[i] != zero && self.session_keys[i] == *key))
            .ok_or(GameError::NotAPlayer)
    }

    pub fn player_index(&self, key: &Pubkey) -> R<usize> {
        self.players.iter().position(|p| p == key).ok_or(GameError::NotAPlayer)
    }

    pub fn place_bet(&mut self, player: usize, amount: u64, now: i64) -> R<()> {
        if self.status != BETTING {
            return Err(GameError::WrongStatus);
        }
        if self.bet_placed[player] == 1 {
            return Err(GameError::AlreadyBet);
        }
        if amount < self.min_bet || amount > self.max_bet.min(self.bankrolls[player]) {
            return Err(GameError::BetOutOfRange);
        }
        self.bets[player] = amount;
        self.bet_placed[player] = 1;
        if self.bet_placed.iter().all(|&b| b == 1) {
            self.status = AWAIT_DECK;
            self.turn_deadline = now + TURN_SECS;
        }
        Ok(())
    }

    /// Dealer publishes the Merkle root of the round's per-card commitments; play starts (cards still hidden).
    pub fn commit_deck(&mut self, root: [u8; 32], now: i64) -> R<()> {
        if self.status != AWAIT_DECK || self.private_deal == 1 {
            return Err(GameError::WrongStatus);
        }
        self.begin_round(root, now)
    }

    /// Private-deal games: any caller may start the round once both bets are in (there is no deck to commit).
    pub fn start_private_round(&mut self, now: i64) -> R<()> {
        if self.status != AWAIT_DECK || self.private_deal == 0 {
            return Err(GameError::WrongStatus);
        }
        self.begin_round([0; 32], now)
    }

    fn begin_round(&mut self, root: [u8; 32], now: i64) -> R<()> {
        self.deck_root = root;
        let chips = [self.bankrolls[0] - self.bets[0], self.bankrolls[1] - self.bets[1]];
        *self.round_mut() = Round::start(self.bets, chips)?;
        self.next_card = 0;
        self.status = IN_ROUND;
        self.turn_deadline = now + TURN_SECS;
        Ok(())
    }

    /// Dealer reveals the next card with its salt and a Merkle proof for this position.
    pub fn reveal_card(&mut self, card: u8, salt: &[u8; 32], proof: &[[u8; 32]], now: i64) -> R<()> {
        if self.status != IN_ROUND || self.private_deal == 1 {
            return Err(GameError::WrongStatus);
        }
        if !self.round().needs_card() {
            return Err(GameError::NoCardNeeded);
        }
        let i = self.card_index() as usize;
        let leaf = card_commitment(self.game_id, self.rounds_played, i as u8, card, salt);
        if i >= DECK || !verify_merkle(&self.deck_root, leaf, i, proof) {
            return Err(GameError::BadCardProof);
        }
        self.supply_card(card, now)
    }

    /// Private-deal games: any caller deals the next card; the program derives it from the private seed.
    pub fn deal_private(&mut self, seed: &[u8; 32], now: i64) -> R<u8> {
        if self.status != IN_ROUND || self.private_deal == 0 {
            return Err(GameError::WrongStatus);
        }
        if !self.round().needs_card() {
            return Err(GameError::NoCardNeeded);
        }
        let card = private_deck(seed, self.game_id, self.rounds_played)[self.card_index() as usize];
        self.supply_card(card, now)?;
        Ok(card)
    }

    fn supply_card(&mut self, card: u8, now: i64) -> R<()> {
        let hole_draw = self.round().stage == HOLE;
        self.round_mut().supply(card)?;
        // The hole card (position 5) is revealed out of order, only when needed; every other draw is in order.
        if !hole_draw {
            self.next_card += 1;
            if self.next_card == HOLE_INDEX {
                self.next_card += 1;
            }
        }
        self.after_round_change(now);
        Ok(())
    }

    pub fn act(&mut self, player: usize, action: u8, now: i64) -> R<()> {
        if self.status != IN_ROUND {
            return Err(GameError::WrongStatus);
        }
        self.round_mut().act(player, action)?;
        self.after_round_change(now);
        Ok(())
    }

    /// Dealer may stand for a player who ran out the clock.
    pub fn timeout_stand(&mut self, now: i64) -> R<()> {
        if self.status != IN_ROUND {
            return Err(GameError::WrongStatus);
        }
        let p = self.round().turn().ok_or(GameError::WrongStatus)?;
        if now < self.turn_deadline {
            return Err(GameError::NotYetTimedOut);
        }
        self.act(p, STAND, now)
    }

    /// Anyone may end a stalled game once the clock has run out, in a state where nobody owes a move that
    /// the engine could make for them. The unfinished round is discarded: bets are only debited when a round
    /// settles, so every bankroll stands as it was before the round. (A dealer who stalls can therefore void
    /// a round it is losing. That is a known limitation: see docs/ESCROW.md.)
    pub fn abort_stalled(&mut self, now: i64) -> R<()> {
        let stalled = match self.status {
            BETTING | AWAIT_DECK => true,
            IN_ROUND => self.round().needs_card(),
            _ => false,
        };
        if !stalled {
            return Err(GameError::WrongStatus);
        }
        if now < self.turn_deadline {
            return Err(GameError::NotYetTimedOut);
        }
        // Betting stalls are the players' fault; a missing commit or reveal is the dealer's.
        if self.status != BETTING {
            self.dealer_stalled = 1;
        }
        self.bets = [0; PLAYERS];
        self.bet_placed = [0; PLAYERS];
        self.status = FINISHED;
        Ok(())
    }

    /// Slash paid to each player when the dealer stalled: a quarter of the house stake apiece (half in total).
    pub fn dealer_penalty(&self) -> u64 {
        if self.dealer_stalled == 1 { self.house_stake / 4 } else { 0 }
    }

    /// Lamports owed to each player and to the dealer when the vault holds `vault` lamports.
    /// Players are paid first, in seat order, each capped by what is left; the dealer gets the rest.
    pub fn payouts(&self, vault: u64) -> [u64; 3] {
        let mut left = vault;
        let mut out = [0u64; 3];
        for p in 0..PLAYERS {
            let want = self.bankrolls[p].saturating_mul(self.lamports_per_chip).saturating_add(self.dealer_penalty());
            out[p] = want.min(left);
            left -= out[p];
        }
        out[2] = left;
        out
    }

    fn after_round_change(&mut self, now: i64) {
        if self.round().is_settled() {
            for p in 0..PLAYERS {
                self.bankrolls[p] = self.round().players[p].chips;
            }
            self.rounds_played += 1;
            self.bets = [0; PLAYERS];
            self.bet_placed = [0; PLAYERS];
            let broke = self.bankrolls.iter().any(|&b| b < self.min_bet);
            self.status = if self.rounds_played >= self.max_rounds || broke { FINISHED } else { BETTING };
            self.turn_deadline = now + BET_SECS;
        } else {
            // Whoever is expected to move next (a player, or the dealer revealing) gets TURN_SECS.
            self.turn_deadline = now + TURN_SECS;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bj_engine::{HIT, STAND};

    fn salt(i: u8) -> [u8; 32] {
        [i; 32]
    }

    fn new_game(max_rounds: u16) -> Game {
        let mut g: Game = bytemuck::Zeroable::zeroed();
        g.players = [Pubkey::new_from_array([1; 32]), Pubkey::new_from_array([2; 32])];
        g.dealer = Pubkey::new_from_array([9; 32]);
        g.bankrolls = [100, 100];
        g.lamports_per_chip = 1000;
        g.house_stake = 400_000;
        g.house_funded = 1;
        g.min_bet = 10;
        g.max_bet = 50;
        g.max_rounds = max_rounds;
        g.game_id = 7;
        g.status = BETTING;
        g
    }

    /// Merkle root + leaves for a stacked deck (card ids), padded with arbitrary cards.
    fn commits(g: &Game, first: &[u8]) -> ([u8; 32], Vec<[u8; 32]>, [u8; DECK]) {
        let mut cards = [0u8; DECK];
        for i in 0..DECK {
            cards[i] = if i < first.len() { first[i] } else { (i % 13) as u8 + 13 };
        }
        let leaves: Vec<[u8; 32]> =
            (0..DECK).map(|i| card_commitment(g.game_id, g.rounds_played, i as u8, cards[i], &salt(i as u8))).collect();
        (merkle_root(&leaves), leaves, cards)
    }

    fn deal_all(g: &mut Game, cards: &[u8; DECK], leaves: &[[u8; 32]]) {
        while g.status == IN_ROUND && g.round().needs_card() {
            let i = g.card_index() as usize;
            g.reveal_card(cards[i], &salt(i as u8), &merkle_proof(leaves, i), 0).unwrap();
        }
    }

    // ids: A=0..K=12 spades, hearts +13, diamonds +26, clubs +39
    const KS: u8 = 12;
    const S8: u8 = 7;
    const D7: u8 = 26 + 6;
    const H9: u8 = 13 + 8;
    const H7: u8 = 13 + 6;
    const KC: u8 = 39 + 12;

    /// Layout the TypeScript client (src/chain/duel.ts) hardcodes. Change both together.
    #[test]
    fn account_layout_matches_the_typescript_client() {
        use core::mem::{offset_of, size_of};
        assert_eq!(offset_of!(Game, players), 0);
        assert_eq!(offset_of!(Game, dealer), 64);
        assert_eq!(offset_of!(Game, deck_root), 96);
        assert_eq!(offset_of!(Game, round_raw), 128);
        assert_eq!(size_of::<Round>(), 376);
        assert_eq!(offset_of!(Game, bankrolls), 504);
        assert_eq!(offset_of!(Game, bets), 520);
        assert_eq!(offset_of!(Game, min_bet), 536);
        assert_eq!(offset_of!(Game, max_bet), 544);
        assert_eq!(offset_of!(Game, turn_deadline), 552);
        assert_eq!(offset_of!(Game, game_id), 560);
        assert_eq!(offset_of!(Game, rounds_played), 568);
        assert_eq!(offset_of!(Game, max_rounds), 570);
        assert_eq!(offset_of!(Game, next_card), 572);
        assert_eq!(offset_of!(Game, status), 573);
        assert_eq!(offset_of!(Game, bet_placed), 574);
        assert_eq!(offset_of!(Game, house_funded), 576);
        assert_eq!(offset_of!(Game, lamports_per_chip), 584);
        assert_eq!(offset_of!(Game, house_stake), 592);
        assert_eq!(offset_of!(Game, session_keys), 600);
        assert_eq!(offset_of!(Game, dealer_stalled), 664);
        assert_eq!(offset_of!(Game, bump), 665);
        assert_eq!(size_of::<Game>(), 672);
    }

    #[test]
    fn merkle_root_matches_the_typescript_dealer() {
        // deck = cards 0..51, salt_i = [i; 32], game 7, round 3 (same construction as test/duel.test.ts)
        let leaves: Vec<[u8; 32]> = (0..52u8).map(|i| card_commitment(7, 3, i, i, &[i; 32])).collect();
        let hex: String = merkle_root(&leaves).iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "341da9fcd39703877515eba6d30d5c85c86eef9387103609ecf58cdc9eb334cb");
        for i in [0usize, 1, 17, 51] {
            assert!(verify_merkle(&merkle_root(&leaves), leaves[i], i, &merkle_proof(&leaves, i)));
        }
    }

    #[test]
    fn card_commitment_matches_the_typescript_dealer() {
        // reference value computed independently with Python hashlib; the TS test asserts the same hex
        let h = card_commitment(7, 3, 9, 40, &[5; 32]);
        let hex: String = h.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "f67a71b715f9799afabe90cc7caa8445c4155e13420a0343cd7c18a369c00e85");
    }

    #[test]
    fn full_round_with_commit_reveal() {
        let mut g = new_game(1);
        g.place_bet(0, 10, 0).unwrap();
        assert_eq!(g.status, BETTING);
        g.place_bet(1, 10, 0).unwrap();
        assert_eq!(g.status, AWAIT_DECK);
        let (root, leaves, cards) = commits(&g, &[KS, S8, D7, H9, H7, KC]); // p0 19, p1 15, dealer 17
        g.commit_deck(root, 0).unwrap();
        deal_all(&mut g, &cards, &leaves);
        assert_eq!(g.round().turn(), Some(0));
        g.act(0, STAND, 100).unwrap();
        assert_eq!(g.turn_deadline, 130);
        g.act(1, STAND, 101).unwrap();
        // players are done, but the hole card has not been revealed: nothing is settled yet
        assert_eq!((g.status, g.round().dealer_n, g.card_index()), (IN_ROUND, 1, 5));
        assert_eq!(g.bankrolls, [100, 100]);
        deal_all(&mut g, &cards, &leaves);
        assert_eq!(g.bankrolls, [110, 90]);
        assert_eq!(g.status, FINISHED);
        assert_eq!(g.rounds_played, 1);
    }

    /// A real serialized account (discriminator + bytes) for the TypeScript decoder test.
    /// Regenerate with `UPDATE_FIXTURES=1 cargo test -p bj-duel account_fixture`.
    #[test]
    fn account_fixture_for_typescript() {
        let mut g = new_game(2);
        g.place_bet(0, 10, 0).unwrap();
        g.place_bet(1, 10, 0).unwrap();
        let (root, leaves, cards) = commits(&g, &[KS, S8, D7, H9, H7, KC]);
        g.commit_deck(root, 0).unwrap();
        deal_all(&mut g, &cards, &leaves);
        g.act(0, STAND, 100).unwrap();
        g.act(1, STAND, 101).unwrap();
        deal_all(&mut g, &cards, &leaves); // hole card out: round 1 settled; p0 19 beats dealer 17, p1 15 loses
        let mut bytes = Game::DISCRIMINATOR.to_vec();
        bytes.extend_from_slice(bytemuck::bytes_of(&g));
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../fixtures/game-account.hex");
        if std::env::var("UPDATE_FIXTURES").is_ok() {
            std::fs::write(path, &hex).unwrap();
        }
        assert_eq!(std::fs::read_to_string(path).unwrap(), hex, "fixture is stale: rerun with UPDATE_FIXTURES=1");
    }

    #[test]
    fn dealer_cannot_swap_a_card_after_committing() {
        let mut g = new_game(1);
        g.place_bet(0, 10, 0).unwrap();
        g.place_bet(1, 10, 0).unwrap();
        let (root, leaves, cards) = commits(&g, &[KS, S8, D7, H9, H7, KC]);
        g.commit_deck(root, 0).unwrap();
        // wrong card for position 0, wrong salt for position 0
        let p0 = merkle_proof(&leaves, 0);
        assert_eq!(g.reveal_card(cards[0] + 1, &salt(0), &p0, 0), Err(GameError::BadCardProof));
        assert_eq!(g.reveal_card(cards[0], &salt(1), &p0, 0), Err(GameError::BadCardProof));
        // a valid card + proof for a different position is not accepted either
        assert_eq!(g.reveal_card(cards[1], &salt(1), &merkle_proof(&leaves, 1), 0), Err(GameError::BadCardProof));
        // truncated or tampered proofs fail
        assert_eq!(g.reveal_card(cards[0], &salt(0), &p0[..5], 0), Err(GameError::BadCardProof));
        let mut bad = p0.clone();
        bad[2][0] ^= 1;
        assert_eq!(g.reveal_card(cards[0], &salt(0), &bad, 0), Err(GameError::BadCardProof));
        g.reveal_card(cards[0], &salt(0), &p0, 0).unwrap();
    }

    #[test]
    fn stalled_games_can_be_aborted_only_after_the_deadline() {
        // betting stall
        let mut g = new_game(5);
        g.turn_deadline = 100;
        assert_eq!(g.abort_stalled(99), Err(GameError::NotYetTimedOut));
        g.place_bet(0, 10, 90).unwrap();
        g.abort_stalled(100).unwrap();
        assert_eq!((g.status, g.bets, g.bankrolls), (FINISHED, [0, 0], [100, 100]));
        assert_eq!(g.abort_stalled(100), Err(GameError::WrongStatus));

        // dealer never commits
        let mut g = new_game(6);
        g.place_bet(0, 10, 0).unwrap();
        g.place_bet(1, 10, 50).unwrap();
        assert_eq!(g.turn_deadline, 50 + TURN_SECS);
        assert_eq!(g.abort_stalled(50 + TURN_SECS - 1), Err(GameError::NotYetTimedOut));
        g.abort_stalled(50 + TURN_SECS).unwrap();
        assert_eq!(g.bankrolls, [100, 100]);

        // dealer stalls on a reveal; but a player's slow turn is not abortable (timeout_stand handles it)
        let mut g = new_game(7);
        g.place_bet(0, 10, 0).unwrap();
        g.place_bet(1, 10, 0).unwrap();
        let (root, leaves, cards) = commits(&g, &[KS, S8, D7, H9, H7, KC]);
        g.commit_deck(root, 0).unwrap();
        assert_eq!(g.abort_stalled(10_000), Ok(()), "initial deal is waiting on the dealer");
        let mut g = new_game(8);
        g.place_bet(0, 10, 0).unwrap();
        g.place_bet(1, 10, 0).unwrap();
        let (root, leaves2, cards2) = commits(&g, &[KS, S8, D7, H9, H7, KC]);
        g.commit_deck(root, 0).unwrap();
        deal_all(&mut g, &cards2, &leaves2);
        assert_eq!(g.round().stage, bj_engine::AWAIT_ACTION);
        assert_eq!(g.abort_stalled(10_000), Err(GameError::WrongStatus));
        let _ = (leaves, cards);
    }

    #[test]
    fn dealer_stall_slashes_the_house_stake_but_a_betting_stall_does_not() {
        let mut g = new_game(10);
        g.place_bet(0, 10, 0).unwrap();
        g.place_bet(1, 10, 0).unwrap(); // dealer now owes the commit
        g.abort_stalled(TURN_SECS).unwrap();
        assert_eq!(g.dealer_stalled, 1);
        assert_eq!(g.dealer_penalty(), 100_000);
        // vault: two 100-chip buy-ins at 1000 lamports + a 400_000 house stake
        assert_eq!(g.payouts(600_000), [200_000, 200_000, 200_000]);
        assert_eq!(g.payouts(600_000).iter().sum::<u64>(), 600_000);

        let mut g = new_game(11);
        g.turn_deadline = 5;
        g.abort_stalled(5).unwrap(); // nobody bet: players' stall
        assert_eq!(g.dealer_stalled, 0);
        assert_eq!(g.payouts(600_000), [100_000, 100_000, 400_000]);
    }

    #[test]
    fn session_keys_can_play_for_their_player_only() {
        let mut g = new_game(12);
        let (a, b, k) = (g.players[0], g.players[1], Pubkey::new_unique());
        assert_eq!(g.seat_for_play(&k), Err(GameError::NotAPlayer));
        g.session_keys[1] = k;
        assert_eq!((g.seat_for_play(&a), g.seat_for_play(&b), g.seat_for_play(&k)), (Ok(0), Ok(1), Ok(1)));
        // the default (unset) key never matches an unset slot
        assert_eq!(g.seat_for_play(&Pubkey::default()), Err(GameError::NotAPlayer));
        // ...and the strict lookup used for authorising keys ignores session keys
        assert_eq!(g.player_index(&k), Err(GameError::NotAPlayer));
    }

    #[test]
    fn payouts_convert_chips_to_lamports_and_never_exceed_the_vault() {
        let mut g = new_game(9);
        g.lamports_per_chip = 1000;
        g.bankrolls = [120, 80];
        // vault = two 100-chip buy-ins + a 200-chip house stake: everything is covered
        assert_eq!(g.payouts(400_000), [120_000, 80_000, 200_000]);
        // total is conserved whatever the vault holds
        for vault in [0u64, 1, 119_999, 120_000, 150_000, 400_000, 1_000_000] {
            let p = g.payouts(vault);
            assert_eq!(p.iter().sum::<u64>(), vault);
        }
        // an underfunded vault pays seat 0 first, then seat 1
        assert_eq!(g.payouts(150_000), [120_000, 30_000, 0]);
        assert_eq!(g.payouts(100_000), [100_000, 0, 0]);
    }

    #[test]
    fn bet_rules_and_status_gates() {
        let mut g = new_game(2);
        assert_eq!(g.place_bet(0, 5, 0), Err(GameError::BetOutOfRange));
        assert_eq!(g.place_bet(0, 51, 0), Err(GameError::BetOutOfRange));
        g.place_bet(0, 10, 0).unwrap();
        assert_eq!(g.place_bet(0, 10, 0), Err(GameError::AlreadyBet));
        assert_eq!(g.act(0, HIT, 0), Err(GameError::WrongStatus));
        assert_eq!(g.reveal_card(0, &salt(0), &[], 0), Err(GameError::WrongStatus));
        assert_eq!(g.commit_deck([0; 32], 0), Err(GameError::WrongStatus));
        assert_eq!(g.player_index(&Pubkey::new_from_array([3; 32])), Err(GameError::NotAPlayer));
        assert_eq!(g.player_index(&Pubkey::new_from_array([2; 32])), Ok(1));
    }

    #[test]
    fn timeout_stands_for_a_stalled_player() {
        let mut g = new_game(1);
        g.place_bet(0, 10, 0).unwrap();
        g.place_bet(1, 10, 0).unwrap();
        let (root, leaves, cards) = commits(&g, &[KS, S8, D7, H9, H7, KC]);
        g.commit_deck(root, 0).unwrap();
        for i in 0..5 {
            g.reveal_card(cards[i], &salt(i as u8), &merkle_proof(&leaves, i), 1000).unwrap();
        }
        assert_eq!(g.turn_deadline, 1030);
        assert_eq!(g.timeout_stand(1029), Err(GameError::NotYetTimedOut));
        g.timeout_stand(1030).unwrap(); // p0 stands
        assert_eq!(g.round().turn(), Some(1));
    }

    #[test]
    fn match_ends_when_a_player_cannot_cover_min_bet() {
        let mut g = new_game(5);
        g.bankrolls = [100, 15];
        g.place_bet(0, 10, 0).unwrap();
        g.place_bet(1, 10, 0).unwrap();
        // p0 19, p1 15 loses to dealer 17 -> p1 left with 5 < min_bet
        let (root, leaves, cards) = commits(&g, &[KS, S8, D7, H9, H7, KC]);
        g.commit_deck(root, 0).unwrap();
        deal_all(&mut g, &cards, &leaves);
        g.act(0, STAND, 0).unwrap();
        g.act(1, STAND, 0).unwrap();
        deal_all(&mut g, &cards, &leaves);
        assert_eq!(g.bankrolls, [110, 5]);
        assert_eq!(g.status, FINISHED);
        assert_eq!(g.rounds_played, 1);
    }

    #[test]
    fn private_deck_is_a_permutation_and_depends_on_seed_game_and_round() {
        let d = private_deck(&[7; 32], 42, 0);
        let mut sorted = d;
        sorted.sort();
        assert!(sorted.iter().enumerate().all(|(i, &c)| c as usize == i));
        assert_eq!(d, private_deck(&[7; 32], 42, 0));
        assert_ne!(d, private_deck(&[8; 32], 42, 0));
        assert_ne!(d, private_deck(&[7; 32], 43, 0));
        assert_ne!(d, private_deck(&[7; 32], 42, 1));
        // cross-language vector, checked by test/private-deal.test.ts
        println!("VECTOR {:?}", &d[..12]);
    }

    #[test]
    fn private_round_plays_without_any_dealer_input() {
        let mut g = new_game(1);
        g.private_deal = 1;
        let seed = [3u8; 32];
        g.place_bet(0, 20, 0).unwrap();
        g.place_bet(1, 20, 0).unwrap();
        // the dealer's commit/reveal path is closed
        assert!(g.commit_deck([1; 32], 0).is_err());
        g.start_private_round(0).unwrap();
        let mut dealt = 0;
        while g.status == IN_ROUND {
            if g.round().needs_card() {
                let before = g.round().stage;
                g.deal_private(&seed, 0).unwrap();
                dealt += 1;
                let _ = before;
            } else {
                let p = g.round().turn().unwrap();
                g.act(p, STAND, 0).unwrap();
            }
            assert!(dealt < 100);
        }
        assert_eq!(g.status, FINISHED);
        assert_eq!(g.bankrolls[0] + g.bankrolls[1] <= 200 + 40, true);
        assert!(g.reveal_card(0, &[0; 32], &[], 0).is_err());
    }
}
