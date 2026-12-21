import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeck, seededRandom, shuffle } from '../src/index.js';
import { Table, TableError, type TableView } from '../src/server/index.js';
import { stack } from './helpers.js';

// p1 19, p2 15, dealer 7+K = 17 (dealer stands). p1 wins, p2 loses.
const DECK = 'KS 8S 7D 9H 7H KC';

function setup(over: { deck?: string; match?: object; abandonMs?: number } = {}) {
  const views: Record<string, TableView[]> = { p1: [], p2: [] };
  const sendFor = (id: string) => (v: TableView) => void views[id]!.push(v);
  const sends = { p1: sendFor('p1'), p2: sendFor('p2') };
  const table = new Table({
    code: 'TEST',
    newDeck: () => stack(over.deck ?? DECK),
    match: { maxRounds: 2, ...over.match },
    betMs: 1000, turnMs: 1000, abandonMs: over.abandonMs ?? 5000,
  });
  table.join('Ann', sends.p1);
  table.join('Bob', sends.p2);
  const last = (id: 'p1' | 'p2') => views[id]!.at(-1)!;
  return { table, sends, last, views };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('seating', () => {
  it('starts betting when two players sit, and rejects a third', () => {
    const { table, last } = setup();
    expect(last('p1')).toMatchObject({ phase: 'betting', you: 'p1' });
    expect(last('p2').you).toBe('p2');
    expect(() => table.join('Cy', () => {})).toThrow(TableError);
  });

  it('waits with one player', () => {
    const t = new Table({ code: 'X', newDeck: () => stack(DECK) });
    t.join('Ann', () => {});
    expect(t.view('p1').phase).toBe('waiting');
  });
});

describe('betting and hidden information', () => {
  it('validates bets and starts the round once both have bet', () => {
    const { table, last } = setup();
    expect(() => table.placeBet('p1', 5)).toThrow(TableError);
    expect(() => table.placeBet('p1', 101)).toThrow(TableError);
    expect(() => table.placeBet('p1', 10.5)).toThrow(TableError);
    table.placeBet('p1', 10);
    expect(last('p2').players.find((p) => p.id === 'p1')!.hasBet).toBe(true);
    expect(() => table.placeBet('p1', 10)).toThrow(/already/);
    table.placeBet('p2', 20);
    expect(last('p1').phase).toBe('playing');
  });

  it('never sends the hole card or the shoe while the round is live', () => {
    const { table, last } = setup();
    table.placeBet('p1', 10);
    table.placeBet('p2', 10);
    const v = last('p2');
    expect(v.round!.dealer).toEqual([{ rank: '7', suit: 'D' }, null]);
    const json = JSON.stringify(v);
    expect(json).not.toContain('"KC"');
    expect(json).not.toContain('shoe');
    expect(v.legalActions).toEqual([]); // p1's turn
    expect(last('p1').legalActions).toContain('hit');
  });
});

describe('turns', () => {
  const started = () => {
    const s = setup();
    s.table.placeBet('p1', 10);
    s.table.placeBet('p2', 10);
    return s;
  };

  it('rejects acting out of turn and illegal actions', () => {
    const { table } = started();
    expect(() => table.act('p2', 'stand')).toThrow(/Not your turn/);
    expect(() => table.act('p1', 'split')).toThrow(/Cannot split/); // K + 9 is not a pair
  });

  it('plays a full match and reveals the hole card', () => {
    const { table, last } = started();
    table.act('p1', 'stand');
    table.act('p2', 'stand');
    expect(last('p1').round!.dealer[1]).toEqual({ rank: 'K', suit: 'C' });
    expect(last('p1').players.map((p) => p.bankroll)).toEqual([1010, 990]);
    table.placeBet('p1', 10);
    table.placeBet('p2', 10);
    table.act('p1', 'stand');
    table.act('p2', 'stand');
    expect(last('p1').phase).toBe('finished');
    expect(last('p1').outcome).toMatchObject({ winners: ['p1'], reason: 'complete' });
  });

  it('auto-stands a player who runs out the turn clock', () => {
    const { table, last } = started();
    expect(last('p1').deadline).toBe(Date.now() + 1000);
    vi.advanceTimersByTime(1000);
    expect(last('p1').round!.turn!.playerId).toBe('p2');
    vi.advanceTimersByTime(1000);
    expect(last('p1').round!.phase).toBe('settled');
    expect(last('p1').phase).toBe('betting');
    void table;
  });
});

describe('timeouts and absence', () => {
  it('places the minimum bet for anyone who lets the betting clock expire', () => {
    const { table, last } = setup();
    table.placeBet('p1', 50);
    vi.advanceTimersByTime(1000);
    expect(last('p1').phase).toBe('playing');
    expect(last('p1').round!.players.map((p) => p.hands[0]!.bet)).toEqual([50, 10]);
  });

  it('auto-plays for a disconnected player and lets them reconnect with their token', () => {
    const views: TableView[] = [];
    const t = new Table({ code: 'R', newDeck: () => stack(DECK), match: { maxRounds: 2 }, turnMs: 1000, abandonMs: 5000 });
    const s1 = () => {};
    const s2 = (v: TableView) => void views.push(v);
    const a = t.join('Ann', s1);
    t.join('Bob', s2);
    t.placeBet('p1', 10);
    t.placeBet('p2', 10);
    t.detach('p1', s1); // p1 is on turn and gone: auto-stand, p2 now on turn
    expect(views.at(-1)!.round!.turn!.playerId).toBe('p2');
    expect(views.at(-1)!.players[0]!.connected).toBe(false);

    const back: TableView[] = [];
    expect(t.attach('wrong', () => {})).toBeNull();
    expect(t.attach(a.token, (v) => back.push(v))).toBe('p1');
    expect(back.at(-1)).toMatchObject({ you: 'p1', phase: 'playing' });
    vi.advanceTimersByTime(60_000);
    expect(views.at(-1)!.outcome?.reason).not.toBe('forfeit'); // reconnect cancelled the forfeit
  });

  it('forfeits a player who stays away', () => {
    const { table, sends, last } = setup({ abandonMs: 5000, match: { maxRounds: 10 } });
    table.detach('p1', sends.p1);
    expect(last('p2').phase).toBe('betting'); // p1's min bet is placed; waiting on p2
    vi.advanceTimersByTime(5000);
    expect(last('p2')).toMatchObject({ phase: 'finished', outcome: { winners: ['p2'], reason: 'forfeit' } });
  });

  it('ignores a stale socket detaching after a reconnect', () => {
    const { table, sends, last } = setup();
    const token = (table as any).seats[0].token as string;
    const fresh = vi.fn();
    table.attach(token, fresh);
    table.detach('p1', sends.p1);
    expect(last('p2').players[0]!.connected).toBe(true);
  });

  it('does not play itself out when nobody is connected', () => {
    const { table, sends } = setup();
    table.detach('p1', sends.p1);
    table.detach('p2', sends.p2);
    vi.advanceTimersByTime(4000);
    expect(table.view('p1').roundsPlayed).toBe(0);
  });
});

describe('random decks', () => {
  it('a real shuffled deck plays through without errors', () => {
    const rnd = seededRandom(5);
    const t = new Table({ code: 'S', newDeck: () => shuffle(createDeck(), rnd), match: { maxRounds: 5 }, turnMs: 10, betMs: 10 });
    t.join('A', () => {});
    t.join('B', () => {});
    vi.advanceTimersByTime(10_000);
    expect(t.view('p1').phase).toBe('finished');
    expect(t.view('p1').roundsPlayed).toBe(5);
  });
});

describe('abandoned lobby', () => {
  it('a creator who leaves an empty table does not crash the server when the abandon timer fires', () => {
    const t = new Table({ code: 'L', newDeck: () => stack(DECK), abandonMs: 5000 });
    const send = () => {};
    const a = t.join('Ann', send);
    t.detach(a.playerId, send);
    expect(() => vi.advanceTimersByTime(6000)).not.toThrow();
  });
});
