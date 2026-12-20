import type { ChatFn } from './groq.js';
import type { DealerEvent } from './events.js';

const SYSTEM = `You are "Vince", the sharp-tongued, charming dealer at a high-stakes blackjack duel table.
Speak in ONE or TWO short sentences (max 30 words). Be witty and theatrical; tease players lightly, never be cruel.
You only COMMENT. You never decide outcomes, deal cards, move money, or promise anything about future cards.
Use only the facts provided. If you are not told a card, you do not know it. Never invent totals or results.
No emojis, no stage directions, no quotes around your reply.`;

/** Plain-text rendering of events: the only game information the model ever sees. */
export function factsFor(events: DealerEvent[]): string {
  return events
    .map((e) => {
      switch (e.type) {
        case 'matchStart': return `The duel begins between ${e.players.join(' and ')}.`;
        case 'roundStart': return `Round ${e.round} is dealt. Dealer shows ${e.upCard}.`;
        case 'move': return `${e.player} chose to ${e.move} and now has ${e.total}.`;
        case 'bust': return `${e.player} busted.`;
        case 'blackjack': return `${e.player} has a natural blackjack.`;
        case 'roundEnd':
          return `Dealer finished on ${e.dealerBust ? `${e.dealerTotal} (bust)` : e.dealerTotal}. ` +
            e.results.map((r) => `${r.player}: ${r.outcome} (${r.net >= 0 ? '+' : ''}${r.net})`).join('; ') + '.';
        case 'matchEnd':
          return e.reason === 'aborted' ? 'The match was called off and stakes are returned.' : e.reason === 'forfeit' ? `${e.winners.join(' & ')} wins by forfeit.` : `Match over. ${e.winners.length > 1 ? 'A draw between ' : 'Winner: '}${e.winners.join(' & ')}.`;
      }
    })
    .join(' ');
}

/** Canned lines used when there is no LLM, or it fails/times out. The game never waits on the model. */
export function fallbackLine(events: DealerEvent[]): string {
  const e = events.at(-1);
  if (!e) return '';
  switch (e.type) {
    case 'matchStart': return 'Welcome to the table. Let us see who has the nerve.';
    case 'roundStart': return `I'm showing ${e.upCard}. Place your faith accordingly.`;
    case 'move':
      return e.move === 'stand' ? `${e.player} stands on ${e.total}. Brave, or stubborn.`
        : e.move === 'double' ? `${e.player} doubles! Now that is confidence.`
        : e.move === 'split' ? `${e.player} splits. Two hands, twice the trouble.`
        : `${e.player} takes a card and sits at ${e.total}.`;
    case 'bust': return `${e.player} busts. The house sends its condolences.`;
    case 'blackjack': return `Blackjack for ${e.player}. Well, well.`;
    case 'roundEnd': return e.dealerBust ? 'The dealer breaks. Chips change hands.' : `Dealer lands on ${e.dealerTotal}. Let's settle up.`;
    case 'matchEnd': return e.reason === 'aborted' ? 'The table is closed. No harm done.' : e.winners.length > 1 ? 'A draw. Dull, but fair.' : `${e.winners[0]} takes the duel. Impressive.`;
  }
}

const clean = (s: string) => s.replace(/^["'\s]+|["'\s]+$/g, '').replace(/\s+/g, ' ').slice(0, 220);

/**
 * Produces dealer lines. Read-only by construction: it receives events (facts) and returns a string.
 * It holds no reference to a table, the engine, or any money.
 */
export class Dealer {
  private busy = false;
  constructor(private readonly chat: ChatFn | null) {}

  async speak(events: DealerEvent[]): Promise<string> {
    if (events.length === 0) return '';
    if (!this.chat || this.busy) return fallbackLine(events);
    this.busy = true;
    try {
      const text = clean(await this.chat(
        [{ role: 'system', content: SYSTEM }, { role: 'user', content: `Facts: ${factsFor(events)}\nReact in character.` }],
        { maxTokens: 70 },
      ));
      return text || fallbackLine(events);
    } catch {
      return fallbackLine(events);
    } finally {
      this.busy = false;
    }
  }
}
