import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Dealer, describeTransition, factsFor, fallbackLine, groqChat, interpret, type ChatFn, type DealerEvent,
} from '../src/dealer/index.js';
import { Table, type TableView } from '../src/server/index.js';
import { stack } from './helpers.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// p1 19, p2 15, dealer 7+K=17
function game() {
  const spectator: TableView[] = [];
  const t = new Table({
    code: 'D', newDeck: () => stack('KS 8S 7D 9H 7H KC 5D 5D'), match: { maxRounds: 2 },
    onView: (v) => spectator.push(v),
  });
  t.join('Ann', () => {});
  t.join('Bob', () => {});
  const events = () => spectator.flatMap((v, i) => describeTransition(spectator[i - 1] ?? null, v));
  return { t, events, spectator };
}

describe('describeTransition', () => {
  it('narrates a whole round from public views', () => {
    const { t, events } = game();
    t.placeBet('p1', 10); t.placeBet('p2', 10);
    t.act('p1', 'stand'); t.act('p2', 'hit');
    const e = events();
    expect(e[0]).toEqual({ type: 'matchStart', players: ['Ann', 'Bob'] });
    expect(e).toContainEqual({ type: 'roundStart', round: 1, upCard: '7D' });
    expect(e).toContainEqual({ type: 'move', player: 'Ann', move: 'stand', total: 19 });
    expect(e).toContainEqual({ type: 'move', player: 'Bob', move: 'hit', total: 20 });
    // each event exactly once
    expect(e.filter((x) => x.type === 'roundStart')).toHaveLength(1);
  });

  it('reports round end once and never mentions the hole card before it is revealed', () => {
    const { t, events } = game();
    t.placeBet('p1', 10); t.placeBet('p2', 10);
    expect(JSON.stringify(events())).not.toContain('KC');
    t.act('p1', 'stand'); t.act('p2', 'stand');
    const ends = events().filter((x) => x.type === 'roundEnd');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ dealerTotal: 17, results: [{ player: 'Ann', outcome: 'win', net: 10 }, { player: 'Bob', outcome: 'lose', net: -10 }] });
  });

  it('flags busts', () => {
    const t = new Table({ code: 'B', newDeck: () => stack('KS 8S 7D 9H 6H KC QD'), onView: (v) => (views.push(v)) });
    const views: TableView[] = [];
    t.join('Ann', () => {}); t.join('Bob', () => {});
    t.placeBet('p1', 10); t.placeBet('p2', 10);
    t.act('p1', 'stand'); t.act('p2', 'hit');
    const e = views.flatMap((v, i) => describeTransition(views[i - 1] ?? null, v));
    expect(e).toContainEqual({ type: 'bust', player: 'Bob' });
  });
});

describe('Dealer', () => {
  const ev: DealerEvent[] = [{ type: 'bust', player: 'Ann' }];

  it('falls back to canned lines with no model, or when the model fails', async () => {
    expect(await new Dealer(null).speak(ev)).toBe(fallbackLine(ev));
    const failing: ChatFn = async () => { throw new Error('boom'); };
    expect(await new Dealer(failing).speak(ev)).toBe(fallbackLine(ev));
    expect(await new Dealer(async () => '   ').speak(ev)).toBe(fallbackLine(ev));
  });

  it('gives the model only facts derived from events, and cleans its reply', async () => {
    const chat = vi.fn<ChatFn>(async () => '  "Ouch, Ann."  ');
    expect(await new Dealer(chat).speak(ev)).toBe('Ouch, Ann.');
    const [messages] = chat.mock.calls[0]!;
    expect(messages[1]!.content).toContain(factsFor(ev));
    expect(messages[0]!.content).toMatch(/never decide outcomes/i);
  });

  it('has no handle on game state: speak() returns text only', async () => {
    expect(typeof (await new Dealer(null).speak(ev))).toBe('string');
    expect(await new Dealer(null).speak([])).toBe('');
  });
});

describe('interpret (suggestions only)', () => {
  const view = (over: Partial<TableView>): TableView => ({
    code: 'X', you: 'p1', phase: 'playing', roundsPlayed: 0, maxRounds: 5, minBet: 10, maxBet: 100,
    players: [{ id: 'p1', name: 'A', connected: true, bankroll: 500, hasBet: false }],
    round: null, legalActions: ['hit', 'stand'], deadline: null, dealerLine: null, fairness: null, outcome: null, ...over,
  });

  it('understands plain phrases without calling the model', async () => {
    const chat = vi.fn<ChatFn>();
    expect((await interpret('hit me!', view({}), chat)).intent).toEqual({ kind: 'action', action: 'hit' });
    expect((await interpret('I think I will stay', view({}), chat)).intent).toEqual({ kind: 'action', action: 'stand' });
    expect((await interpret('bet 50', view({ phase: 'betting', legalActions: [] }), chat)).intent).toEqual({ kind: 'bet', amount: 50 });
    expect((await interpret('all in', view({ phase: 'betting', legalActions: [] }), chat)).intent).toEqual({ kind: 'bet', amount: 100 });
    expect(chat).not.toHaveBeenCalled();
  });

  it('drops intents that are illegal right now', async () => {
    expect((await interpret('double down', view({}), null)).intent).toBeNull();
    expect((await interpret('bet 5000', view({ phase: 'betting', legalActions: [] }), null)).intent).toBeNull();
    expect((await interpret('hit', view({ phase: 'betting', legalActions: [] }), null)).intent).toBeNull();
  });

  it('uses the model for fuzzy text but still validates its answer', async () => {
    const good: ChatFn = async () => '{"kind":"action","action":"stand"}';
    expect((await interpret('I am feeling lucky but cautious', view({}), good)).intent).toEqual({ kind: 'action', action: 'stand' });
    const lying: ChatFn = async () => '{"kind":"action","action":"split"}';
    expect((await interpret('whatever you think', view({}), lying)).intent).toBeNull();
    const chatty: ChatFn = async () => '{"kind":"none","reply":"Patience, friend."}';
    expect(await interpret('how are you', view({}), chatty)).toEqual({ intent: null, reply: 'Patience, friend.' });
    const garbage: ChatFn = async () => 'not json';
    expect((await interpret('hmm', view({}), garbage)).intent).toBeNull();
  });
});

describe('groqChat', () => {
  it('posts an OpenAI-style request with the bearer key and returns the text', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'hi' } }] })));
    vi.stubGlobal('fetch', fetchMock);
    const out = await groqChat({ apiKey: 'k', model: 'm' })([{ role: 'user', content: 'x' }], { json: true });
    expect(out).toBe('hi');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer k');
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'm', response_format: { type: 'json_object' } });
  });

  it('throws on HTTP errors so the caller can fall back', async () => {
    vi.stubGlobal('fetch', async () => new Response('no', { status: 429 }));
    await expect(groqChat({ apiKey: 'k' })([{ role: 'user', content: 'x' }])).rejects.toThrow('Groq 429');
  });
});
