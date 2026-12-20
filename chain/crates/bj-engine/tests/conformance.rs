//! Replays rounds produced by the TypeScript engine (scripts/gen-conformance.ts) and demands identical results.
use bj_engine::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct PlayerOut {
    #[serde(rename = "finalChips")]
    final_chips: u64,
    hands: Vec<(u8, u64, u64)>, // outcome, bet, payout
}

#[derive(Deserialize)]
struct Case {
    deck: Vec<u8>,
    bets: [u64; 2],
    chips: [u64; 2],
    actions: Vec<(usize, u8)>,
    #[serde(rename = "dealerBlackjack")]
    dealer_blackjack: bool,
    players: Vec<PlayerOut>,
}

#[test]
fn matches_typescript_engine_on_every_vector() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("../../../fixtures/conformance.json")).unwrap();
    assert!(cases.len() >= 4000);
    let (mut splits, mut doubles, mut naturals, mut dealer_bj) = (0, 0, 0, 0);

    for (n, c) in cases.iter().enumerate() {
        // chips in the fixture are the balances AFTER the opening bet (matches startRound's contract)
        let mut r = Round::start(c.bets, c.chips).unwrap();
        let (mut next, mut a) = (0usize, 0usize);
        loop {
            while r.needs_card() {
                // the hole card is deck position 5 whenever it is asked for; every other draw goes in order
                let hole = r.stage == HOLE;
                let idx = if hole { HOLE_INDEX as usize } else { next };
                r.supply(c.deck[idx]).unwrap_or_else(|e| panic!("case {n}: supply {e:?}"));
                if !hole {
                    next += 1;
                    if next == HOLE_INDEX as usize { next += 1; }
                }
            }
            if r.is_settled() {
                break;
            }
            let (p, act) = c.actions[a];
            r.act(p, act).unwrap_or_else(|e| panic!("case {n}: action {a} ({p},{act}) rejected: {e:?}"));
            a += 1;
        }
        assert_eq!(a, c.actions.len(), "case {n}: unused actions");
        assert_eq!(r.dealer_blackjack != 0, c.dealer_blackjack, "case {n}: dealer blackjack");
        for (pi, exp) in c.players.iter().enumerate() {
            let pr = &r.players[pi];
            assert_eq!(pr.chips, exp.final_chips, "case {n}: player {pi} final chips");
            assert_eq!(pr.nhands as usize, exp.hands.len(), "case {n}: player {pi} hand count");
            for (hi, &(outcome, bet, payout)) in exp.hands.iter().enumerate() {
                let h = &pr.hands[hi];
                assert_eq!((h.outcome, h.bet, h.payout), (outcome, bet, payout), "case {n}: player {pi} hand {hi}");
            }
            splits += (pr.nhands > 1) as u32;
            doubles += pr.hands[..pr.nhands as usize].iter().any(|h| h.doubled == 1) as u32;
            naturals += pr.hands[..pr.nhands as usize].iter().any(|h| h.outcome == O_BLACKJACK) as u32;
        }
        dealer_bj += c.dealer_blackjack as u32;
    }
    // make sure the vectors actually exercised the interesting paths
    assert!(splits > 100 && doubles > 100 && naturals > 100 && dealer_bj > 50, "{splits} {doubles} {naturals} {dealer_bj}");
    eprintln!("ok: {} cases, {splits} with splits, {doubles} with doubles, {naturals} naturals, {dealer_bj} dealer blackjacks", cases.len());
}
