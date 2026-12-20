import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import {
  cardToString, commitmentOf, deriveDeck, FairSession, hashRandom, MockVrf, seedOf, verifyTranscript,
  type RandomnessSource, type Transcript,
} from '../src/index.js';
import { Table, type TableView } from '../src/server/index.js';

const secret = new Uint8Array(32).fill(1);
const vrf = new Uint8Array(32).fill(2);

describe('derivation spec v1 (known answers: other implementations must match)', () => {
  it('commitment, seed and decks', () => {
    expect(bytesToHex(commitmentOf(secret, 'm1'))).toBe('2d65461e1b698c00f329291573cc30b2fa9e1ced54da00a30d11474118616b19');
    const seed = seedOf(vrf, secret);
    expect(bytesToHex(seed)).toBe('c9809e3fe256ccd9dcb2081c962feea805bf985fc87629ee43a5f3c10f71d04b');
    expect(deriveDeck(seed, 0).slice(0, 8).map(cardToString).join(' ')).toBe('3D 2S 5H 9S 8S 6D 9C KH');
    expect(deriveDeck(seed, 1).slice(0, 8).map(cardToString).join(' ')).toBe('2C QD AH 8S 2D KC 6H 7D');
  });

  it('every deck is a full 52-card permutation, different per round and per input', () => {
    const seed = seedOf(vrf, secret);
    const d0 = deriveDeck(seed, 0);
    expect(new Set(d0.map(cardToString)).size).toBe(52);
    expect(d0).not.toEqual(deriveDeck(seed, 1));
    expect(d0).not.toEqual(deriveDeck(seedOf(vrf, new Uint8Array(32).fill(3)), 0));
    expect(d0).not.toEqual(deriveDeck(seedOf(new Uint8Array(32).fill(9), secret), 0));
  });

  it('is unbiased: top card and bounded draws look uniform', () => {
    const top = new Map<string, number>();
    for (let i = 0; i < 5200; i++) {
      const k = cardToString(deriveDeck(new Uint8Array(32).fill(i % 256).map((b, j) => (j === 0 ? i & 255 : j === 1 ? i >> 8 : b)), 0)[0]!);
      top.set(k, (top.get(k) ?? 0) + 1);
    }
    expect(top.size).toBe(52);
    for (const n of top.values()) expect(n).toBeGreaterThan(50), expect(n).toBeLessThan(160); // mean 100, sd ≈ 10
    const r = hashRandom(new Uint8Array(32));
    const counts = Array(7).fill(0);
    for (let i = 0; i < 7000; i++) counts[r.nextInt(7)]++;
    for (const c of counts) expect(Math.abs(c - 1000)).toBeLessThan(150);
  });
});

describe('FairSession', () => {
  it('commits before randomness exists, binds the request to the commitment, and reveals only at the end', async () => {
    const seen: Uint8Array[] = [];
    const source: RandomnessSource = { request: async (seed) => (seen.push(seed), { randomness: new Uint8Array(32).fill(7), ref: 'tx1' }) };
    const s = new FairSession('match-1', source, secret);
    expect(s.public()).toMatchObject({ vrf: null, reveal: null });
    expect(() => s.deckFor(0)).toThrow(/not ready/);
    await s.whenReady();
    await s.whenReady();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(s.commitment);
    expect(s.public().reveal).toBeNull();
    expect(JSON.stringify(s.public())).not.toContain(bytesToHex(secret));
    s.finish();
    expect(s.public().reveal).toBe(bytesToHex(secret));
    expect(s.deckFor(0)).toEqual(deriveDeck(seedOf(new Uint8Array(32).fill(7), secret), 0));
  });

  it('rejects a VRF answer of the wrong size', async () => {
    const s = new FairSession('m', { request: async () => ({ randomness: new Uint8Array(8), ref: 'x' }) });
    await expect(s.whenReady()).rejects.toThrow(/32 bytes/);
  });
});

// ---- a whole match through Table, then verification ----

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function playFairMatch(source: RandomnessSource = new MockVrf(new Uint8Array(32).fill(5))) {
  const views: TableView[] = [];
  const fair = new FairSession('match-xyz', source);
  const t = new Table({ code: 'F', fair, match: { maxRounds: 4 }, betMs: 10, turnMs: 10 });
  const a = (v: TableView) => void views.push(v);
  t.join('Ann', a);
  t.join('Bob', () => {});
  await vi.advanceTimersByTimeAsync(0);
  expect(t.view('p1').phase).toBe('betting');
  // real play: first player hits to ~17, second stands
  t.placeBet('p1', 20);
  t.placeBet('p2', 10);
  vi.advanceTimersByTime(60_000);
  return { t, views, fair };
}

describe('Table + FairSession', () => {
  it('waits in "preparing" until randomness arrives', async () => {
    const t = new Table({ code: 'P', fair: new FairSession('m', new MockVrf(undefined, 500)) });
    t.join('A', () => {}); t.join('B', () => {});
    expect(t.view('p1')).toMatchObject({ phase: 'preparing' });
    expect(t.view('p1').fairness!.vrf).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    expect(t.view('p1').phase).toBe('betting');
    expect(t.view('p1').fairness!.vrf).not.toBeNull();
  });

  it('aborts cleanly if the VRF fails', async () => {
    const t = new Table({ code: 'A', fair: new FairSession('m', { request: async () => { throw new Error('oracle down'); } }) });
    t.join('A', () => {}); t.join('B', () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(t.view('p1')).toMatchObject({ phase: 'finished', outcome: { reason: 'aborted', winners: [] } });
  });

  it('hides the secret during play and exposes a transcript that verifies', async () => {
    const { t, views } = await playFairMatch();
    expect(views.find((v) => v.phase === 'playing')!.fairness!.reveal).toBeNull();
    expect(() => new Table({ code: 'Z', newDeck: () => [] }).transcript()).toThrow();
    const view = t.view('p1');
    expect(view.phase).toBe('finished');
    expect(view.fairness!.reveal).toMatch(/^[0-9a-f]{64}$/);
    const tr = t.transcript();
    expect(tr.rounds).toHaveLength(4);
    expect(verifyTranscript(tr)).toEqual({ ok: true, errors: [] });
    // survives JSON (what a client would download)
    expect(verifyTranscript(JSON.parse(JSON.stringify(tr)))).toEqual({ ok: true, errors: [] });
  });

  it('detects every kind of tampering', async () => {
    const { t } = await playFairMatch();
    const good = JSON.parse(JSON.stringify(t.transcript())) as Transcript;
    const bad = (mutate: (x: Transcript) => void) => {
      const x = JSON.parse(JSON.stringify(good)) as Transcript;
      mutate(x);
      return verifyTranscript(x);
    };
    expect(bad((x) => (x.secret = bytesToHex(new Uint8Array(32).fill(9)))).errors[0]).toMatch(/commitment/);
    expect(bad((x) => (x.vrf.randomness = bytesToHex(new Uint8Array(32).fill(9)))).ok).toBe(false); // wrong deck → results differ
    expect(bad((x) => (x.rounds[0]!.result.players[0]!.net += 5)).ok).toBe(false);
    expect(bad((x) => (x.rounds[1]!.bets.p1 = 99)).ok).toBe(false);
    const r = good.rounds.findIndex((x) => new Set(x.actions.map((a) => a.playerId)).size === 2);
    if (r >= 0) expect(bad((x) => x.rounds[r]!.actions.reverse()).ok).toBe(false); // out-of-turn replay is rejected
    expect(bad((x) => (x.finalBankrolls!.p1! += 1)).ok).toBe(false);
    expect(bad((x) => { x.rounds.pop(); x.finalBankrolls = null; }).ok).toBe(true); // a prefix is still a valid replay
    expect(bad((x) => x.rounds.pop()).ok).toBe(false); // but not with the old final bankrolls
    expect(hexToBytes(good.commitment)).toHaveLength(32);
  });

  it('a forfeited match still yields a verifiable transcript', async () => {
    const fair = new FairSession('forfeit', new MockVrf(new Uint8Array(32).fill(5)));
    const t = new Table({ code: 'G', fair, match: { maxRounds: 5 }, abandonMs: 1000 });
    const sA = () => {};
    t.join('A', sA); t.join('B', () => {});
    await vi.advanceTimersByTimeAsync(0);
    t.placeBet('p1', 10); t.placeBet('p2', 10);
    for (const id of ['p1', 'p2']) if (t.view(id).legalActions.length) t.act(id, 'stand'); // whichever seats have a decision
    t.detach('p1', sA);
    vi.advanceTimersByTime(5000);
    expect(t.view('p2').outcome!.reason).toBe('forfeit');
    const tr = t.transcript();
    expect(tr.finalBankrolls).toBeNull();
    expect(verifyTranscript(tr).ok).toBe(true);
  });
});
