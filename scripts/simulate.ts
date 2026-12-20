import { playMatch, seededRandom } from '../src/index.js';

const rounds = Number(process.argv[2] ?? 2000);
const seed = Number(process.argv[3] ?? 1);
const m = playMatch(
  { players: [{ id: 'bot', bankroll: 1_000_000 }], maxRounds: rounds, minBet: 10, maxBet: 10 },
  seededRandom(seed),
);
const net = m.bankrolls.bot! - 1_000_000;
console.log(`${rounds} rounds, seed ${seed}: net ${net}, edge ${((net / (rounds * 10)) * 100).toFixed(2)}%`);
