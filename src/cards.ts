export const SUITS = ['S', 'H', 'D', 'C'] as const;
export const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'] as const;

export type Suit = (typeof SUITS)[number];
export type Rank = (typeof RANKS)[number];

export interface Card {
  readonly rank: Rank;
  readonly suit: Suit;
}

/** One ordered deck (or `decks` decks concatenated). Order is canonical, NOT shuffled. */
export function createDeck(decks = 1): Card[] {
  const out: Card[] = [];
  for (let d = 0; d < decks; d++) {
    for (const suit of SUITS) for (const rank of RANKS) out.push({ rank, suit });
  }
  return out;
}

/** Point value of a rank, counting an ace as 11. */
export function rankValue(rank: Rank): number {
  if (rank === 'A') return 11;
  if (rank === 'J' || rank === 'Q' || rank === 'K') return 10;
  return Number(rank);
}

export function cardToString(card: Card): string {
  return `${card.rank}${card.suit}`;
}

/** Parse "AS", "10H", "kd". */
export function parseCard(text: string): Card {
  const s = text.trim().toUpperCase();
  const suit = s.slice(-1) as Suit;
  const rank = s.slice(0, -1) as Rank;
  if (!SUITS.includes(suit) || !RANKS.includes(rank)) throw new Error(`Invalid card: "${text}"`);
  return { rank, suit };
}

/** Parse a whitespace-separated list: "AS 10H 5D". */
export function parseCards(text: string): Card[] {
  return text.trim().split(/\s+/).filter(Boolean).map(parseCard);
}

export interface HandValue {
  /** Best total ≤ 21 if one exists, otherwise the (busted) hard total. */
  total: number;
  /** True when an ace is currently counted as 11. */
  soft: boolean;
  bust: boolean;
  /** Exactly two cards totalling 21. (Callers decide whether a split hand may count it.) */
  naturalTwentyOne: boolean;
}

export function evaluate(cards: readonly Card[]): HandValue {
  let hard = 0;
  let aces = 0;
  for (const c of cards) {
    if (c.rank === 'A') aces++;
    hard += c.rank === 'A' ? 1 : rankValue(c.rank);
  }
  const soft = aces > 0 && hard + 10 <= 21;
  const total = soft ? hard + 10 : hard;
  return { total, soft, bust: total > 21, naturalTwentyOne: cards.length === 2 && total === 21 };
}
