import { describe, expect, it } from 'vitest';
import { createDeck, evaluate, parseCards, shuffle, seededRandom } from '../src/index.js';

describe('evaluate', () => {
  it('values hands', () => {
    expect(evaluate(parseCards('AS KH'))).toMatchObject({ total: 21, soft: true, naturalTwentyOne: true });
    expect(evaluate(parseCards('AS 6H'))).toMatchObject({ total: 17, soft: true });
    expect(evaluate(parseCards('AS 6H 10D'))).toMatchObject({ total: 17, soft: false });
    expect(evaluate(parseCards('AS AH 9D'))).toMatchObject({ total: 21, soft: true, naturalTwentyOne: false });
    expect(evaluate(parseCards('AS AH AD AC'))).toMatchObject({ total: 14, soft: true });
    expect(evaluate(parseCards('KS QH 5D'))).toMatchObject({ total: 25, bust: true });
    expect(evaluate(parseCards('7S 7H 7D')).total).toBe(21);
  });
});

describe('deck + shuffle', () => {
  it('has 52 unique cards per deck', () => {
    expect(createDeck()).toHaveLength(52);
    expect(new Set(createDeck().map((c) => c.rank + c.suit)).size).toBe(52);
    expect(createDeck(6)).toHaveLength(312);
  });

  it('is deterministic per seed, a permutation, and does not mutate input', () => {
    const deck = createDeck();
    const copy = [...deck];
    const a = shuffle(deck, seededRandom(7));
    const b = shuffle(deck, seededRandom(7));
    const c = shuffle(deck, seededRandom(8));
    expect(deck).toEqual(copy);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(a).not.toEqual(deck);
    const key = (cs: typeof deck) => cs.map((x) => x.rank + x.suit).sort();
    expect(key(a)).toEqual(key(deck));
  });
});
