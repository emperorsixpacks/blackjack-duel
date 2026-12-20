import { Dealer } from '../dealer/dealer.js';
import { describeTransition } from '../dealer/events.js';
import type { ChatFn } from '../dealer/groq.js';
import { interpret, type Interpretation } from '../dealer/intent.js';
import type { TableView } from '../server/protocol.js';
import type { GameState } from './duel.js';
import { viewFromGame } from './view.js';

/**
 * The AI dealer for one on-chain game. It only ever sees spectator views derived from public chain state, and
 * produces display text and suggestions: it has no keys and no way to touch the game, bets or funds.
 */
export class GameWatcher {
  private prev: TableView | null = null;
  private dealer: Dealer;
  line: { seq: number; text: string } | null = null;
  last: GameState | null = null;

  constructor(chat: ChatFn | null, private readonly read: () => Promise<GameState | null>) {
    this.dealer = new Dealer(chat);
  }

  /** Read the game once and let the dealer react to whatever changed since the last call. */
  async tick(): Promise<void> {
    const g = await this.read();
    if (!g) return;
    this.last = g;
    const view = viewFromGame(g);
    const events = describeTransition(this.prev, view);
    this.prev = view;
    if (!events.length) return;
    const text = await this.dealer.speak(events);
    if (text) this.line = { seq: (this.line?.seq ?? 0) + 1, text };
  }

  /** Free text from a player -> a *suggestion* (never executed). `you` is the player's seat, 'p0' or 'p1'. */
  async suggest(text: string, you: string, chat: ChatFn | null): Promise<Interpretation> {
    if (!this.last) return { intent: null, reply: 'The game has not started yet.' };
    return interpret(text, viewFromGame(this.last, { you }), chat);
  }
}
