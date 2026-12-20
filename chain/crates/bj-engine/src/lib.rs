//! Deterministic two-player blackjack round, port of `src/round.ts` (default rules: dealer stands on soft 17,
//! blackjack pays 3:2, double after split, up to 4 hands, split aces get one card).
//!
//! **Resumable draws.** On-chain, cards are revealed one at a time by the dealer, so the engine never draws by
//! itself. It reports `needs_card()`, and `supply(card)` hands it the next card in deck order. Feeding it cards
//! in order is exactly equivalent to the TypeScript engine dealing from the front of the same deck.
//!
//! All types are `repr(C)` `Pod` (no padding) so they can live in a zero-copy Anchor account.
use bytemuck::{Pod, Zeroable};

pub const PLAYERS: usize = 2;
pub const MAX_HANDS: usize = 4;
pub const MAX_CARDS: usize = 12;
pub const DECK: usize = 52;

// Card id = suit * 13 + rank; suit order S,H,D,C and rank order A,2..10,J,Q,K (same as `createDeck()`).
pub fn rank_value(card: u8) -> u8 {
    match card % 13 {
        0 => 11,
        r if r >= 9 => 10,
        r => r + 1,
    }
}

/// (total, soft)
pub fn evaluate(cards: &[u8]) -> (u8, bool) {
    let (mut hard, mut aces) = (0u32, 0u32);
    for &c in cards {
        if c % 13 == 0 {
            aces += 1;
            hard += 1;
        } else {
            hard += rank_value(c) as u32;
        }
    }
    let soft = aces > 0 && hard + 10 <= 21;
    ((if soft { hard + 10 } else { hard }) as u8, soft)
}

// hand status
pub const ACTIVE: u8 = 0;
pub const STOOD: u8 = 1;
pub const BUST: u8 = 2;
pub const BLACKJACK: u8 = 3;

// outcome
pub const O_BUST: u8 = 0;
pub const O_LOSE: u8 = 1;
pub const O_PUSH: u8 = 2;
pub const O_WIN: u8 = 3;
pub const O_BLACKJACK: u8 = 4;

// stage
pub const DEALING: u8 = 0;
pub const AWAIT_ACTION: u8 = 1;
pub const PENDING_HIT: u8 = 2;
pub const PENDING_DOUBLE: u8 = 3;
pub const PENDING_SPLIT: u8 = 4;
pub const DEALER_DRAW: u8 = 5;
pub const SETTLED: u8 = 6;
/// Waiting for the dealer's hole card (deck position 5). It stays unrevealed on-chain until it is needed:
/// right after the deal when the up-card is an ace or ten (the peek), otherwise once the players are done.
pub const HOLE: u8 = 7;
/// Deck position of the dealer's hole card.
pub const HOLE_INDEX: u8 = 5;

// actions
pub const HIT: u8 = 0;
pub const STAND: u8 = 1;
pub const DOUBLE: u8 = 2;
pub const SPLIT: u8 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EngineError {
    NotYourTurn,
    IllegalAction,
    WrongStage,
    BadBet,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable, Debug, PartialEq, Eq)]
pub struct Hand {
    pub bet: u64,
    /// Chips returned for this hand after settlement (stake included).
    pub payout: u64,
    pub cards: [u8; MAX_CARDS],
    pub n: u8,
    pub status: u8,
    pub doubled: u8,
    pub from_split: u8,
    pub outcome: u8,
    pub _pad: [u8; 7],
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable, Debug, PartialEq, Eq)]
pub struct PlayerRound {
    /// Chips not currently wagered. After settlement this is the final bankroll.
    pub chips: u64,
    pub hands: [Hand; MAX_HANDS],
    pub nhands: u8,
    pub _pad: [u8; 7],
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable, Debug, PartialEq, Eq)]
pub struct Round {
    pub players: [PlayerRound; PLAYERS],
    pub dealer: [u8; MAX_CARDS],
    pub dealer_n: u8,
    pub hole_revealed: u8,
    pub stage: u8,
    pub turn_player: u8,
    pub turn_hand: u8,
    /// Dealing: 0..=5. PendingSplit: 0 or 1.
    pub step: u8,
    pub dealer_blackjack: u8,
    pub _pad: [u8; 5],
}

impl Round {
    pub const fn zeroed() -> Self {
        // SAFETY-free: Pod types are valid when all-zero.
        unsafe { core::mem::zeroed() }
    }

    /// Begin a round. `chips[i]` is the player's balance AFTER the opening bet was taken.
    pub fn start(bets: [u64; PLAYERS], chips: [u64; PLAYERS]) -> Result<Self, EngineError> {
        if bets.iter().any(|&b| b == 0) {
            return Err(EngineError::BadBet);
        }
        let mut r = Self::zeroed();
        for i in 0..PLAYERS {
            r.players[i].chips = chips[i];
            r.players[i].nhands = 1;
            r.players[i].hands[0].bet = bets[i];
        }
        r.stage = DEALING;
        Ok(r)
    }

    pub fn needs_card(&self) -> bool {
        matches!(self.stage, DEALING | PENDING_HIT | PENDING_DOUBLE | PENDING_SPLIT | DEALER_DRAW | HOLE)
    }

    pub fn is_settled(&self) -> bool {
        self.stage == SETTLED
    }

    /// Provide the next card from the deck.
    pub fn supply(&mut self, card: u8) -> Result<(), EngineError> {
        if card as usize >= DECK {
            return Err(EngineError::IllegalAction);
        }
        let (p, h) = (self.turn_player as usize, self.turn_hand as usize);
        match self.stage {
            DEALING => {
                match self.step {
                    0 | 1 => self.push_hand(self.step as usize, 0, card),
                    2 => self.push_dealer(card),
                    3 | 4 => self.push_hand(self.step as usize - 3, 0, card),
                    _ => return Err(EngineError::WrongStage),
                }
                if self.step == 4 {
                    self.step = 0;
                    self.after_deal();
                } else {
                    self.step += 1;
                }
            }
            PENDING_HIT => {
                self.push_hand(p, h, card);
                self.settle_hand(p, h);
                self.advance(p, h);
            }
            PENDING_DOUBLE => {
                self.push_hand(p, h, card);
                let hand = &mut self.players[p].hands[h];
                hand.status = if evaluate(&hand.cards[..hand.n as usize]).0 > 21 { BUST } else { STOOD };
                self.advance(p, h);
            }
            PENDING_SPLIT => {
                let idx = h + self.step as usize;
                self.push_hand(p, idx, card);
                if self.players[p].hands[idx].cards[0] % 13 == 0 {
                    self.players[p].hands[idx].status = STOOD;
                } else {
                    self.settle_hand(p, idx);
                }
                if self.step == 0 {
                    self.step = 1;
                } else {
                    self.step = 0;
                    self.advance(p, h);
                }
            }
            HOLE => {
                self.push_dealer(card);
                self.hole_revealed = 1;
                if self.step == 0 {
                    self.after_peek();
                } else {
                    self.step = 0;
                    self.finish();
                }
            }
            DEALER_DRAW => {
                self.push_dealer(card);
                if !self.dealer_must_hit() {
                    self.settle();
                }
            }
            _ => return Err(EngineError::WrongStage),
        }
        Ok(())
    }

    pub fn legal(&self, player: usize, action: u8) -> bool {
        if self.stage != AWAIT_ACTION || self.turn_player as usize != player {
            return false;
        }
        let pr = &self.players[player];
        let hand = &pr.hands[self.turn_hand as usize];
        if hand.status != ACTIVE {
            return false;
        }
        let two = hand.n == 2;
        let can_afford = pr.chips >= hand.bet;
        match action {
            HIT | STAND => true,
            DOUBLE => two && can_afford && (hand.from_split == 0 || true), // doubleAfterSplit = true
            SPLIT => {
                two && can_afford
                    && rank_value(hand.cards[0]) == rank_value(hand.cards[1])
                    && (pr.nhands as usize) < MAX_HANDS
            }
            _ => false,
        }
    }

    pub fn act(&mut self, player: usize, action: u8) -> Result<(), EngineError> {
        if self.stage != AWAIT_ACTION || self.turn_player as usize != player {
            return Err(EngineError::NotYourTurn);
        }
        if !self.legal(player, action) {
            return Err(EngineError::IllegalAction);
        }
        let h = self.turn_hand as usize;
        match action {
            STAND => {
                self.players[player].hands[h].status = STOOD;
                self.advance(player, h);
            }
            HIT => self.stage = PENDING_HIT,
            DOUBLE => {
                let pr = &mut self.players[player];
                pr.chips -= pr.hands[h].bet;
                pr.hands[h].bet *= 2;
                pr.hands[h].doubled = 1;
                self.stage = PENDING_DOUBLE;
            }
            SPLIT => {
                let pr = &mut self.players[player];
                let bet = pr.hands[h].bet;
                pr.chips -= bet;
                let (c0, c1) = (pr.hands[h].cards[0], pr.hands[h].cards[1]);
                // make room: shift hands after h one place right
                let n = pr.nhands as usize;
                let mut i = n;
                while i > h + 1 {
                    pr.hands[i] = pr.hands[i - 1];
                    i -= 1;
                }
                for (slot, c) in [(h, c0), (h + 1, c1)] {
                    let mut nh = Hand::zeroed();
                    nh.bet = bet;
                    nh.cards[0] = c;
                    nh.n = 1;
                    nh.from_split = 1;
                    pr.hands[slot] = nh;
                }
                pr.nhands += 1;
                self.step = 0;
                self.stage = PENDING_SPLIT;
            }
            _ => return Err(EngineError::IllegalAction),
        }
        Ok(())
    }

    /// Player index owed a decision right now.
    pub fn turn(&self) -> Option<usize> {
        (self.stage == AWAIT_ACTION).then_some(self.turn_player as usize)
    }

    // ---- internals ----

    fn push_hand(&mut self, p: usize, h: usize, card: u8) {
        let hand = &mut self.players[p].hands[h];
        hand.cards[hand.n as usize] = card;
        hand.n += 1;
    }

    fn push_dealer(&mut self, card: u8) {
        self.dealer[self.dealer_n as usize] = card;
        self.dealer_n += 1;
    }

    fn settle_hand(&mut self, p: usize, h: usize) {
        let hand = &mut self.players[p].hands[h];
        let (t, _) = evaluate(&hand.cards[..hand.n as usize]);
        if t > 21 {
            hand.status = BUST;
        } else if t == 21 {
            hand.status = STOOD;
        }
    }

    /// All four opening cards are out; the hole card is not. Players' naturals are known now.
    fn after_deal(&mut self) {
        for p in 0..PLAYERS {
            let hand = &mut self.players[p].hands[0];
            if hand.n == 2 && evaluate(&hand.cards[..2]).0 == 21 {
                hand.status = BLACKJACK;
            }
        }
        if rank_value(self.dealer[0]) >= 10 {
            // The dealer peeks: only now does the hole card come out.
            self.stage = HOLE;
            self.step = 0;
        } else {
            self.advance(0, 0);
        }
    }

    /// The hole card is in after a peek.
    fn after_peek(&mut self) {
        let bj = evaluate(&self.dealer[..2]).0 == 21;
        self.dealer_blackjack = bj as u8;
        if bj {
            for p in 0..PLAYERS {
                for h in 0..self.players[p].nhands as usize {
                    if self.players[p].hands[h].status == ACTIVE {
                        self.players[p].hands[h].status = STOOD;
                    }
                }
            }
            self.finish();
        } else {
            self.advance(0, 0);
        }
    }

    fn advance(&mut self, from_p: usize, from_h: usize) {
        for p in from_p..PLAYERS {
            let start = if p == from_p { from_h } else { 0 };
            for h in start..self.players[p].nhands as usize {
                if self.players[p].hands[h].status == ACTIVE {
                    self.turn_player = p as u8;
                    self.turn_hand = h as u8;
                    self.stage = AWAIT_ACTION;
                    return;
                }
            }
        }
        self.finish();
    }

    fn dealer_must_hit(&self) -> bool {
        let (t, soft) = evaluate(&self.dealer[..self.dealer_n as usize]);
        let _ = soft; // S17: never hit soft 17
        t < 17
    }

    fn finish(&mut self) {
        if self.dealer_n < 2 {
            // Players are done and nobody has seen the hole card yet: the dealer reveals it now.
            self.stage = HOLE;
            self.step = 1;
            return;
        }
        self.hole_revealed = 1;
        let contested = self.players.iter().any(|p| p.hands[..p.nhands as usize].iter().any(|h| h.status == STOOD));
        if contested && self.dealer_must_hit() {
            self.stage = DEALER_DRAW;
        } else {
            self.settle();
        }
    }

    fn settle(&mut self) {
        let (dt, _) = evaluate(&self.dealer[..self.dealer_n as usize]);
        let dealer_bj = self.dealer_n == 2 && dt == 21;
        let dealer_bust = dt > 21;
        self.dealer_blackjack = dealer_bj as u8;
        for p in 0..PLAYERS {
            let mut returned = 0u64;
            for h in 0..self.players[p].nhands as usize {
                let hand = &mut self.players[p].hands[h];
                let (t, _) = evaluate(&hand.cards[..hand.n as usize]);
                let (outcome, payout) = if hand.status == BUST {
                    (O_BUST, 0)
                } else if hand.status == BLACKJACK {
                    if dealer_bj {
                        (O_PUSH, hand.bet)
                    } else {
                        (O_BLACKJACK, hand.bet + hand.bet * 3 / 2)
                    }
                } else if dealer_bj || (!dealer_bust && t < dt) {
                    (O_LOSE, 0)
                } else if dealer_bust || t > dt {
                    (O_WIN, hand.bet * 2)
                } else {
                    (O_PUSH, hand.bet)
                };
                hand.outcome = outcome;
                hand.payout = payout;
                returned += payout;
            }
            self.players[p].chips += returned;
        }
        self.stage = SETTLED;
    }
}

impl Hand {
    pub const fn zeroed() -> Self {
        unsafe { core::mem::zeroed() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn c(s: &str) -> u8 {
        let b = s.as_bytes();
        let suit = match b[b.len() - 1] { b'S' => 0, b'H' => 1, b'D' => 2, _ => 3 };
        let rank = match b[0] { b'A' => 0, b'J' => 10, b'Q' => 11, b'K' => 12, b'1' => 9, d => d - b'1' };
        suit * 13 + rank
    }

    fn run(deck: &[u8], bets: [u64; 2], chips: [u64; 2], acts: &[(usize, u8)]) -> Round {
        let mut r = Round::start(bets, chips).unwrap();
        let mut i = 0;
        let mut a = 0;
        loop {
            while r.needs_card() {
                if r.stage == HOLE {
                    r.supply(deck[HOLE_INDEX as usize]).unwrap();
                } else {
                    r.supply(deck[i]).unwrap();
                    i += 1;
                    if i == HOLE_INDEX as usize { i += 1; }
                }
            }
            if r.is_settled() || a == acts.len() {
                return r;
            }
            r.act(acts[a].0, acts[a].1).unwrap();
            a += 1;
        }
    }

    #[test]
    fn pod_layout_has_no_padding() {
        assert_eq!(core::mem::size_of::<Hand>(), 40);
        assert_eq!(core::mem::size_of::<PlayerRound>(), 8 + 4 * 40 + 8);
        assert_eq!(core::mem::size_of::<Round>() % 8, 0);
    }

    /// Offsets the TypeScript decoder (src/chain/duel.ts) hardcodes. Change both together.
    #[test]
    fn layout_matches_the_typescript_decoder() {
        use core::mem::offset_of;
        assert_eq!(offset_of!(Hand, payout), 8);
        assert_eq!(offset_of!(Hand, cards), 16);
        assert_eq!(offset_of!(Hand, n), 28);
        assert_eq!(offset_of!(Hand, status), 29);
        assert_eq!(offset_of!(Hand, doubled), 30);
        assert_eq!(offset_of!(Hand, outcome), 32);
        assert_eq!(offset_of!(PlayerRound, hands), 8);
        assert_eq!(offset_of!(PlayerRound, nhands), 168);
        assert_eq!(core::mem::size_of::<PlayerRound>(), 176);
        assert_eq!(offset_of!(Round, dealer), 352);
        assert_eq!(offset_of!(Round, dealer_n), 364);
        assert_eq!(offset_of!(Round, hole_revealed), 365);
        assert_eq!(offset_of!(Round, stage), 366);
        assert_eq!(offset_of!(Round, turn_player), 367);
        assert_eq!(offset_of!(Round, dealer_blackjack), 370);
    }

    #[test]
    fn card_ids_match_ts_deck_order() {
        assert_eq!(c("AS"), 0);
        assert_eq!(c("KS"), 12);
        assert_eq!(c("10H"), 13 + 9);
        assert_eq!(c("AC"), 39);
        assert_eq!(rank_value(c("KD")), 10);
        assert_eq!(evaluate(&[c("AS"), c("AH"), c("9D")]), (21, true));
    }

    #[test]
    fn duel_example_from_ts_tests() {
        // test/match.test.ts: p1 KS+9H=19, p2 8S+7H=15, dealer 7D+KC=17 -> p1 wins, p2 loses
        let r = run(&[c("KS"), c("8S"), c("7D"), c("9H"), c("7H"), c("KC")], [10, 10], [90, 90], &[(0, STAND), (1, STAND)]);
        assert!(r.is_settled());
        assert_eq!(r.players[0].chips, 110);
        assert_eq!(r.players[1].chips, 90);
        assert_eq!(r.players[0].hands[0].outcome, O_WIN);
        assert_eq!(r.players[1].hands[0].outcome, O_LOSE);
    }

    #[test]
    fn natural_pays_three_to_two_and_dealer_stays_put() {
        let r = run(&[c("AS"), c("5D"), c("9C"), c("KH"), c("2C"), c("9D")], [10, 10], [0, 0], &[(1, STAND)]);
        // p0: A+K natural; p1: 5+2 -> stand; dealer 9C? order: p0,p1,dealer,p0,p1,dealer
        assert_eq!(r.players[0].hands[0].outcome, O_BLACKJACK);
        assert_eq!(r.players[0].chips, 25);
    }

    #[test]
    fn split_aces_one_card_each() {
        let deck = [c("AS"), c("5D"), c("6D"), c("AH"), c("7C"), c("9C"), c("KS"), c("5H"), c("4H")];
        let r = run(&deck, [10, 10], [10, 0], &[(0, SPLIT), (1, STAND)]);
        assert!(r.is_settled());
        assert_eq!(r.players[0].nhands, 2);
        assert_eq!(r.players[0].hands[0].outcome, O_WIN); // A+K = 21 is not a natural
        assert_eq!(r.players[0].hands[0].payout, 20);
    }

    #[test]
    fn hole_card_is_requested_only_when_needed() {
        // Up-card ten: the hole is requested right after the deal (the peek), at deck position 5.
        let mut r = Round::start([10, 10], [0, 0]).unwrap();
        for card in [c("9S"), c("8S"), c("KD"), c("9H"), c("8H")] {
            r.supply(card).unwrap();
        }
        assert_eq!((r.stage, r.dealer_n), (HOLE, 1));
        r.supply(c("7C")).unwrap();
        assert_eq!((r.stage, r.dealer_n, r.hole_revealed), (AWAIT_ACTION, 2, 1));

        // Up-card six: players act first; the hole is requested once they are done.
        let mut r = Round::start([10, 10], [0, 0]).unwrap();
        for card in [c("9S"), c("8S"), c("6D"), c("9H"), c("8H")] {
            r.supply(card).unwrap();
        }
        r.act(0, STAND).unwrap();
        r.act(1, STAND).unwrap();
        assert_eq!((r.stage, r.dealer_n), (HOLE, 1));
        r.supply(c("KC")).unwrap(); // 6 + 10 = 16: dealer must draw
        assert_eq!(r.stage, DEALER_DRAW);
    }

    #[test]
    fn rejects_out_of_turn_and_illegal() {
        let mut r = Round::start([10, 10], [0, 0]).unwrap();
        for card in [c("9S"), c("8S"), c("6D"), c("9H"), c("8H")] {
            r.supply(card).unwrap();
        }
        assert_eq!((r.stage, r.dealer_n), (AWAIT_ACTION, 1), "no peek on a 6: the hole card stays out of the account");
        assert_eq!(r.act(1, STAND), Err(EngineError::NotYourTurn));
        assert_eq!(r.act(0, DOUBLE), Err(EngineError::IllegalAction)); // no chips
        assert_eq!(r.act(0, SPLIT), Err(EngineError::IllegalAction));
    }
}
