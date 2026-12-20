import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { FairSession, MockVrf, createDeck } from '../src/index.js';
import {
  actIx, cardCommitment, cardId, commitDeckIx, joinGameIx, vaultPda, settleIx, fundHouseIx, cancelGameIx, abortStalledIx, setSessionIx, merkleProof, merkleRoot, createGameIx, decodeGame, delegateGameIx, DUEL_PROGRAM_ID, endGameIx, gamePda,
  nextDealerMove, placeBetIx, revealCardIx, STAGE, STATUS, type GameState,
} from '../src/chain/index.js';
import idl from '../src/chain/bj_duel.idl.json' with { type: 'json' };

const fixture = hexToBytes(readFileSync('chain/fixtures/game-account.hex', 'utf8').trim());

describe('hash and card encoding shared with the program', () => {
  it('commitment equals the Rust/Python reference vector', () => {
    expect(bytesToHex(cardCommitment(7n, 3, 9, 40, new Uint8Array(32).fill(5)))).toBe('f67a71b715f9799afabe90cc7caa8445c4155e13420a0343cd7c18a369c00e85');
  });
  it('card ids follow createDeck order', () => {
    createDeck().forEach((c, i) => expect(cardId(c)).toBe(i));
  });
});

describe('decodeGame (bytes produced by the Rust program)', () => {
  const g = decodeGame(fixture);
  it('reads the settled first round', () => {
    expect(g.gameId).toBe(7n);
    expect(g.status).toBe(STATUS.betting); // 1 of 2 rounds done
    expect(g.roundsPlayed).toBe(1);
    expect(g.maxRounds).toBe(2);
    expect(g.bankrolls).toEqual([110n, 90n]);
    expect(g.minBet).toBe(10n);
    expect(g.maxBet).toBe(50n);
    expect([g.houseFunded, g.lamportsPerChip, g.houseStake]).toEqual([true, 1000n, 400_000n]);
    expect(g.dealerStalled).toBe(false);
    expect(g.sessionKeys.map((k) => k.toBase58())).toEqual([new PublicKey(new Uint8Array(32)).toBase58(), new PublicKey(new Uint8Array(32)).toBase58()]);
    expect(g.players.map((p) => p.toBytes()[0])).toEqual([1, 2]);
    expect(g.dealer.toBytes()[0]).toBe(9);
    expect(g.round.stage).toBe(STAGE.settled);
    expect(g.round.holeRevealed).toBe(true);
  });
  it('reads hands, cards and outcomes', () => {
    // p0 K♠ 9♥ (19) wins, p1 8♠ 7♥ (15) loses, dealer 7♦ K♣ (17)
    expect(g.round.dealerCards).toEqual([26 + 6, 39 + 12]);
    expect(g.round.players[0]!.hands[0]).toMatchObject({ cards: [12, 13 + 8], bet: 10n, payout: 20n, outcome: 'win' });
    expect(g.round.players[1]!.hands[0]).toMatchObject({ cards: [7, 13 + 6], bet: 10n, payout: 0n, outcome: 'lose' });
    expect(g.round.players[0]!.chips).toBe(110n);
  });
  it('rejects foreign data', () => {
    expect(() => decodeGame(new Uint8Array(100))).toThrow();
    const bad = Uint8Array.from(fixture); bad[0] = (bad[0]! + 1) & 255;
    expect(() => decodeGame(bad)).toThrow();
  });
});

describe('instruction builders follow the IDL', () => {
  const [a, b, d] = [Keypair.generate().publicKey, Keypair.generate().publicKey, Keypair.generate().publicKey];
  it('create_game encodes args in IDL order', () => {
    const i = createGameIx({ creator: a, gameId: 9n, dealer: d, bankroll: 1000n, minBet: 10n, maxBet: 100n, maxRounds: 5, lamportsPerChip: 1000n, houseStake: 2_000_000n });
    expect([...i.data.subarray(0, 8)]).toEqual(idl.instructions.find((x) => x.name === 'create_game')!.discriminator);
    expect(i.data.readBigUInt64LE(8)).toBe(9n);
    expect(new PublicKey(i.data.subarray(16, 48)).equals(d)).toBe(true);
    expect(i.data.readBigUInt64LE(48)).toBe(1000n);
    expect(i.data.readUInt16LE(72)).toBe(5);
    expect(i.data.readBigUInt64LE(74)).toBe(1000n);
    expect(i.data.readBigUInt64LE(82)).toBe(2_000_000n);
    expect(i.keys[1]!.pubkey.equals(gamePda(9n))).toBe(true);
    expect(i.keys[2]!.pubkey.equals(vaultPda(9n))).toBe(true);
    expect(i.keys.map((k) => k.isSigner)).toEqual([true, false, false, false]);
  });
  it('escrow instructions use the vault and the payees recorded in the game', () => {
    const g = { players: [a, b] as [PublicKey, PublicKey], dealer: d };
    const s = settleIx(Keypair.generate().publicKey, 9n, g);
    expect(s.keys.map((k) => k.pubkey.toBase58())).toEqual(expect.arrayContaining([vaultPda(9n), a, b, d].map((k) => k.toBase58())));
    expect(s.keys.filter((k) => k.isSigner)).toHaveLength(1);
    expect(fundHouseIx(d, 9n).keys[0]!.isSigner).toBe(true);
    expect(joinGameIx(b, 9n).keys.some((k) => k.pubkey.equals(vaultPda(9n)) && k.isWritable)).toBe(true);
    expect(cancelGameIx(a, 9n, g).data.length).toBe(8);
    expect(abortStalledIx(a, 9n).data.length).toBe(8);
    const ss = setSessionIx(a, 9n, b);
    expect(ss.data.length).toBe(8 + 32);
    expect(new PublicKey(ss.data.subarray(8)).equals(b)).toBe(true);
    expect(ss.keys[0]!.isSigner).toBe(true);
    expect(vaultPda(9n).equals(gamePda(9n))).toBe(false);
  });
  it('gamePda is deterministic per id', () => {
    expect(gamePda(1n).equals(gamePda(1n))).toBe(true);
    expect(gamePda(1n).equals(gamePda(2n))).toBe(false);
    expect(DUEL_PROGRAM_ID.toBase58()).toBe(idl.address);
  });
  it('commit_deck sends one 32-byte root', () => {
    const i = commitDeckIx(d, 9n, new Uint8Array(32).fill(5));
    expect(i.data.length).toBe(8 + 32);
    expect(() => commitDeckIx(d, 9n, new Uint8Array(31))).toThrow();
  });
  it('merkle root equals the Rust reference vector', () => {
    const leaves = Array.from({ length: 52 }, (_, n) => cardCommitment(7n, 3, n, n, new Uint8Array(32).fill(n)));
    expect(bytesToHex(merkleRoot(leaves))).toBe('341da9fcd39703877515eba6d30d5c85c86eef9387103609ecf58cdc9eb334cb');
    expect(merkleProof(leaves, 17)).toHaveLength(6);
  });
  it('small instructions encode their arguments', () => {
    expect(placeBetIx(a, 9n, 25n).data.readBigUInt64LE(8)).toBe(25n);
    expect(actIx(a, 9n, 'double').data[8]).toBe(2);
    const r = revealCardIx(d, 9n, 40, new Uint8Array(32).fill(1), Array.from({ length: 6 }, () => new Uint8Array(32)));
    expect(r.data[8]).toBe(40);
    expect(r.data.length).toBe(8 + 1 + 32 + 4 + 6 * 32);
    expect(() => revealCardIx(d, 9n, 40, new Uint8Array(32), [])).toThrow();
    expect(delegateGameIx(a, 9n, b).keys.at(-1)!.pubkey.equals(b)).toBe(true);
    expect(endGameIx(a, 9n).keys.map((k) => k.pubkey.toBase58())).toContain('Magic11111111111111111111111111111111111111');
  });
});

describe('dealer move selection', () => {
  const dealer = Keypair.generate().publicKey;
  const base = (over: Partial<GameState>, round: Partial<GameState['round']> = {}): GameState => {
    const g = decodeGame(fixture);
    return { ...g, dealer, ...over, round: { ...g.round, ...round } };
  };
  const mkFair = async () => { const f = new FairSession('m', new MockVrf(new Uint8Array(32).fill(3))); await f.whenReady(); return f; };

  it('commits the round deck when bets are in, with commitments that open to the derived cards', async () => {
    const fair = await mkFair();
    const i = nextDealerMove(base({ status: STATUS.awaitDeck, roundsPlayed: 1 }), { signer: dealer, fair, nowSec: 0 })!;
    const deck = fair.deckFor(1);
    const leaves = deck.map((c, n) => cardCommitment(7n, 1, n, cardId(c), fair.saltFor(1, n)));
    expect(bytesToHex(i.data.subarray(8))).toBe(bytesToHex(merkleRoot(leaves)));
  });

  it('reveals exactly the next card while a draw is pending', async () => {
    const fair = await mkFair();
    for (const stage of [STAGE.dealing, STAGE.pendingHit, STAGE.pendingDouble, STAGE.pendingSplit, STAGE.dealerDraw]) {
      const i = nextDealerMove(base({ status: STATUS.inRound, nextCard: 4 }, { stage }), { signer: dealer, fair, nowSec: 0 })!;
      expect(i.data[8]).toBe(cardId(fair.deckFor(1)[4]!));
      expect(bytesToHex(i.data.subarray(9, 41))).toBe(bytesToHex(fair.saltFor(1, 4)));
      expect(i.data.length).toBe(8 + 1 + 32 + 4 + 6 * 32);
    }
  });

  it('reveals the hole card (position 5) out of order, and the next draw is position 6', async () => {
    const fair = await mkFair();
    const hole = nextDealerMove(base({ status: STATUS.inRound, nextCard: 6 }, { stage: STAGE.hole }), { signer: dealer, fair, nowSec: 0 })!;
    expect(hole.data[8]).toBe(cardId(fair.deckFor(1)[5]!));
    const hit = nextDealerMove(base({ status: STATUS.inRound, nextCard: 6 }, { stage: STAGE.pendingHit }), { signer: dealer, fair, nowSec: 0 })!;
    expect(hit.data[8]).toBe(cardId(fair.deckFor(1)[6]!));
  });

  it('waits for players, stands for them only after the deadline, and is idle otherwise', async () => {
    const fair = await mkFair();
    const turn = base({ status: STATUS.inRound, turnDeadline: 1000n }, { stage: STAGE.awaitAction });
    expect(nextDealerMove(turn, { signer: dealer, fair, nowSec: 999 })).toBeNull();
    expect(nextDealerMove(turn, { signer: dealer, fair, nowSec: 1000 })).not.toBeNull();
    expect(nextDealerMove(base({ status: STATUS.betting }), { signer: dealer, fair, nowSec: 0 })).toBeNull();
    expect(nextDealerMove(base({ status: STATUS.finished }), { signer: dealer, fair, nowSec: 0 })).toBeNull();
  });

  it('refuses to act for a different dealer', async () => {
    const fair = await mkFair();
    expect(() => nextDealerMove(base({ status: STATUS.awaitDeck }), { signer: Keypair.generate().publicKey, fair, nowSec: 0 })).toThrow(/not this game/);
  });
});
