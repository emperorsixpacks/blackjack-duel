import type { ActionType } from '../round.js';
import type { Intent, TableView } from '../server/protocol.js';
import type { ChatFn } from './groq.js';

export interface Interpretation { reply: string; intent: Intent | null }

const ACTIONS: ActionType[] = ['hit', 'stand', 'double', 'split'];
const SYNONYMS: [RegExp, ActionType][] = [
  [/\b(hit|another card|one more|card)\b/i, 'hit'],
  [/\b(stand|stay|hold|stick|no more)\b/i, 'stand'],
  [/\b(double|double down)\b/i, 'double'],
  [/\bsplit\b/i, 'split'],
];

/** Intent must be possible RIGHT NOW for this viewer; anything else is dropped. */
export function validate(intent: Intent | null, v: TableView): Intent | null {
  if (!intent) return null;
  if (intent.kind === 'action') return v.phase === 'playing' && v.legalActions.includes(intent.action) ? intent : null;
  const me = v.players.find((p) => p.id === v.you);
  const ok = v.phase === 'betting' && me && !me.hasBet && Number.isInteger(intent.amount) &&
    intent.amount >= v.minBet && intent.amount <= Math.min(v.maxBet, me.bankroll);
  return ok ? intent : null;
}

function quick(text: string, v: TableView): Intent | null {
  const me = v.players.find((p) => p.id === v.you);
  if (v.phase === 'betting' && me) {
    if (/\b(all in|max|maximum)\b/i.test(text)) return { kind: 'bet', amount: Math.min(v.maxBet, me.bankroll) };
    if (/\bmin(imum)?\b/i.test(text)) return { kind: 'bet', amount: v.minBet };
    const n = text.match(/\b(\d+)\b/);
    if (n) return { kind: 'bet', amount: Number(n[1]) };
  }
  for (const [re, action] of SYNONYMS) if (re.test(text)) return { kind: 'action', action };
  return null;
}

/**
 * Turns free text into a SUGGESTED intent. It never acts: the player must send the real
 * bet/action message themselves, and the server still validates it.
 */
export async function interpret(text: string, v: TableView, chat: ChatFn | null): Promise<Interpretation> {
  const fast = validate(quick(text, v), v);
  if (fast) return { intent: fast, reply: describe(fast) };

  if (chat) {
    try {
      const raw = await chat(
        [
          {
            role: 'system',
            content:
              'Map a blackjack player\'s message to ONE command. Reply with JSON only: ' +
              '{"kind":"action","action":"hit|stand|double|split"} or {"kind":"bet","amount":<integer>} or {"kind":"none","reply":"<short in-character answer>"}. ' +
              `Phase: ${v.phase}. Legal actions: ${v.legalActions.join(',') || 'none'}. Bet range: ${v.minBet}-${v.maxBet}.`,
          },
          { role: 'user', content: text.slice(0, 200) },
        ],
        { json: true, maxTokens: 60 },
      );
      const j = JSON.parse(raw) as { kind?: string; action?: string; amount?: number; reply?: string };
      let intent: Intent | null = null;
      if (j.kind === 'action' && ACTIONS.includes(j.action as ActionType)) intent = { kind: 'action', action: j.action as ActionType };
      else if (j.kind === 'bet' && typeof j.amount === 'number') intent = { kind: 'bet', amount: j.amount };
      intent = validate(intent, v);
      if (intent) return { intent, reply: describe(intent) };
      if (typeof j.reply === 'string' && j.reply) return { intent: null, reply: j.reply.slice(0, 200) };
    } catch {
      /* fall through */
    }
  }
  return { intent: null, reply: v.phase === 'betting' ? 'Name your bet.' : v.legalActions.length ? `Your options: ${v.legalActions.join(', ')}.` : 'Patience. Not your move yet.' };
}

const describe = (i: Intent) => (i.kind === 'bet' ? `You want to bet ${i.amount}?` : `You want to ${i.action}?`);
