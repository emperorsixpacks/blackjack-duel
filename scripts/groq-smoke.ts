// Live check of the Groq dealer. Needs GROQ_API_KEY. Prints the model's lines and intent parsing; nothing else.
//   GROQ_API_KEY=... npx tsx scripts/groq-smoke.ts
import { groqFromEnv, interpret } from '../src/dealer/index.js';

const chat = groqFromEnv();
if (!chat) { console.error('GROQ_API_KEY is not set'); process.exit(2); }
const reply = await chat([
  { role: 'system', content: 'You are a witty blackjack dealer. One short line, no emojis.' },
  { role: 'user', content: 'Player busts with 24. React.' },
]);
console.log('dealer line:', JSON.stringify(reply));
const view = { phase: 'playing', you: 'p0', players: [{ id: 'p0', name: 'Ann', connected: true, bankroll: 500, hasBet: true }], legalActions: ['hit', 'stand'], minBet: 10, maxBet: 100 } as never;
for (const t of ['hit me', 'bet fifty', "I'll take another card please", 'what is the weather']) {
  console.log(JSON.stringify(t), '→', JSON.stringify(await interpret(t, view, chat)));
}
