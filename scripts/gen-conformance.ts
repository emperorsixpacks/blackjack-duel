// Generates chain/fixtures/conformance.json: random 2-player rounds played by the TypeScript engine.
// The Rust engine must reproduce every result exactly.
import { mkdirSync, writeFileSync } from 'node:fs';
import { applyAction, createDeck, DeckExhaustedError, legalActions, seededRandom, shuffle, startRound, SUITS, RANKS, type ActionType, type Card, type RoundState } from '../src/index.js';

const code = (c: Card) => SUITS.indexOf(c.suit) * 13 + RANKS.indexOf(c.rank);
const OUT = { bust: 0, lose: 1, push: 2, win: 3, blackjack: 4 } as const;
const rnd = seededRandom(20261220);
const cases: unknown[] = [];
const seen = new Set<string>();

while (cases.length < 4000) {
  const bets = [1 + rnd.nextInt(50), 1 + rnd.nextInt(50)];
  const chips = [rnd.nextInt(3) === 0 ? rnd.nextInt(30) : 500, rnd.nextInt(3) === 0 ? rnd.nextInt(30) : 500];
  const deck = shuffle(createDeck(), rnd);
  let s: RoundState;
  const actions: [number, ActionType][] = [];
  try {
    s = startRound({ players: [0, 1].map((i) => ({ id: `p${i}`, bet: bets[i]!, chips: chips[i]! })), deck });
    while (s.phase === 'playerTurns') {
      const pi = s.turn!.player;
      const legal = legalActions(s, `p${pi}`);
      // bias towards interesting actions so doubles/splits are well covered
      const pick = legal.includes('split') && rnd.nextInt(2) ? 'split' : legal.includes('double') && rnd.nextInt(3) === 0 ? 'double' : legal[rnd.nextInt(legal.length)]!;
      actions.push([pi, pick]);
      s = applyAction(s, { playerId: `p${pi}`, type: pick });
    }
  } catch (e) {
    if (e instanceof DeckExhaustedError) continue;
    throw e;
  }
  const r = s.result!;
  actions.forEach(([, t]) => seen.add(t));
  cases.push({
    deck: deck.map(code), bets, chips, actions: actions.map(([p, t]) => [p, ['hit', 'stand', 'double', 'split'].indexOf(t)]),
    dealerTotal: r.dealerTotal, dealerBlackjack: r.dealerBlackjack, dealerBust: r.dealerBust,
    players: r.players.map((p) => ({ finalChips: p.finalChips, hands: p.hands.map((h) => [OUT[h.outcome], h.bet, h.payout]) })),
  });
}
if (seen.size < 4) throw new Error('fixture does not cover every action');
mkdirSync('chain/fixtures', { recursive: true });
writeFileSync('chain/fixtures/conformance.json', JSON.stringify(cases));
console.log(`wrote ${cases.length} cases; actions covered: ${[...seen].join(',')}`);
process.exit(0);
