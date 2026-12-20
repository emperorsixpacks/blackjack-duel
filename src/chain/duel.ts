import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { SLOT_HASHES, VRF_PROGRAM_ID } from './onchain-vrf.js';
import {
  DELEGATION_PROGRAM_ID, EPHEMERAL_VAULT_ID, MAGIC_CONTEXT_ID, PERMISSION_PROGRAM_ID, permissionPdaFromAccount, MAGIC_PROGRAM_ID, delegateBufferPdaFromDelegatedAccountAndOwnerProgram,
  delegationMetadataPdaFromDelegatedAccount, delegationRecordPdaFromDelegatedAccount,
} from '@magicblock-labs/ephemeral-rollups-sdk';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { RANKS, SUITS, type Card } from '../cards.js';
import idl from './bj_duel.idl.json' with { type: 'json' };

export const DUEL_PROGRAM_ID = new PublicKey(idl.address);
export const GAME_SEED = Buffer.from('game');

// ---- addresses ----

const u64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
export const gamePda = (gameId: bigint, programId = DUEL_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([GAME_SEED, u64(gameId)], programId)[0];

// ---- merkle commitments ----

const TREE_DEPTH = 6; // 64 leaves >= 52 cards. Must equal TREE_DEPTH in game.rs.
const node = (l: Uint8Array, r: Uint8Array) => sha256(concatBytes(utf8ToBytes('bjduel/node/v1'), l, r));
const leafLevel = (leaves: Uint8Array[]) =>
  Array.from({ length: 1 << TREE_DEPTH }, (_, i) => leaves[i] ?? new Uint8Array(32));
const up = (level: Uint8Array[]) => Array.from({ length: level.length / 2 }, (_, i) => node(level[2 * i]!, level[2 * i + 1]!));

export function merkleRoot(leaves: Uint8Array[]): Uint8Array {
  let level = leafLevel(leaves);
  while (level.length > 1) level = up(level);
  return level[0]!;
}

/** Sibling hashes from leaf `index` to the root (TREE_DEPTH of them). */
export function merkleProof(leaves: Uint8Array[], index: number): Uint8Array[] {
  let level = leafLevel(leaves);
  const proof: Uint8Array[] = [];
  for (let idx = index; level.length > 1; idx >>= 1) {
    proof.push(level[idx ^ 1]!);
    level = up(level);
  }
  return proof;
}

// ---- cards ----

/** Same ids as the Rust engine and `createDeck()`: suit * 13 + rank. */
export const cardId = (c: Card) => SUITS.indexOf(c.suit) * 13 + RANKS.indexOf(c.rank);

/** Must equal `card_commitment` in programs/bj-duel/src/game.rs (shared test vector). */
export function cardCommitment(gameId: bigint, round: number, index: number, card: number, salt: Uint8Array): Uint8Array {
  const r = Buffer.alloc(2); r.writeUInt16LE(round);
  return sha256(concatBytes(utf8ToBytes('bjduel/card/v1'), u64(gameId), r, new Uint8Array([index]), new Uint8Array([card]), salt));
}

// ---- instructions ----

const ixDef = (name: string) => idl.instructions.find((i) => i.name === name)!;
const disc = (name: string) => Buffer.from(ixDef(name).discriminator);

type Meta = { pubkey: PublicKey; writable?: boolean; signer?: boolean };
function build(name: string, data: Buffer, accounts: Record<string, PublicKey>, programId = DUEL_PROGRAM_ID): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    // order and flags come from the IDL so they cannot drift from the program
    keys: ixDef(name).accounts.map((a: { name: string; writable?: boolean; signer?: boolean }) => ({
      pubkey: accounts[a.name] ?? (() => { throw new Error(`missing account ${a.name} for ${name}`); })(),
      isWritable: !!a.writable,
      isSigner: !!a.signer,
    })),
    data: Buffer.concat([disc(name), data]),
  });
}

export const vaultPda = (gameId: bigint, programId = DUEL_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([Buffer.from('vault'), u64(gameId)], programId)[0];

/** Creator escrows `bankroll * lamportsPerChip`. `houseStake` (lamports) must be >= twice that; the dealer funds it next. */
export const createGameIx = (o: {
  creator: PublicKey; gameId: bigint; dealer: PublicKey; bankroll: bigint; minBet: bigint; maxBet: bigint; maxRounds: number;
  lamportsPerChip: bigint; houseStake: bigint;
  /** Cards derived in-program from a private TEE seed: the dealer service never sees the deck. */
  privateDeal?: boolean;
}) => {
  const rounds = Buffer.alloc(2); rounds.writeUInt16LE(o.maxRounds);
  return build('create_game',
    Buffer.concat([u64(o.gameId), o.dealer.toBuffer(), u64(o.bankroll), u64(o.minBet), u64(o.maxBet), rounds, u64(o.lamportsPerChip), u64(o.houseStake), Buffer.from([o.privateDeal ? 1 : 0])]),
    { creator: o.creator, game: gamePda(o.gameId), vault: vaultPda(o.gameId), system_program: SystemProgram.programId });
};

export const fundHouseIx = (dealer: PublicKey, gameId: bigint) =>
  build('fund_house', Buffer.alloc(0), { dealer, game: gamePda(gameId), vault: vaultPda(gameId), system_program: SystemProgram.programId });

export const joinGameIx = (opponent: PublicKey, gameId: bigint) =>
  build('join_game', Buffer.alloc(0), { opponent, game: gamePda(gameId), vault: vaultPda(gameId), system_program: SystemProgram.programId });

/** Base layer, after `end_game` returned the account. Permissionless: payees are read from the game account. */
export const settleIx = (caller: PublicKey, gameId: bigint, g: { players: PublicKey[]; dealer: PublicKey }) =>
  build('settle', Buffer.alloc(0), {
    caller, game: gamePda(gameId), vault: vaultPda(gameId),
    player0: g.players[0]!, player1: g.players[1]!, dealer: g.dealer, system_program: SystemProgram.programId,
  });

/** Before anyone has joined: refunds the creator and the dealer. The opponent slot is still the default key. */
export const cancelGameIx = (caller: PublicKey, gameId: bigint, g: { players: PublicKey[]; dealer: PublicKey }) =>
  build('cancel_game', Buffer.alloc(0), {
    caller, game: gamePda(gameId), vault: vaultPda(gameId),
    player0: g.players[0]!, dealer: g.dealer, system_program: SystemProgram.programId,
  });

/** A player authorises a throwaway key to bet and act for them in this game (nothing else). Either layer. */
export const setSessionIx = (player: PublicKey, gameId: bigint, key: PublicKey) =>
  build('set_session', key.toBuffer(), { signer: player, game: gamePda(gameId) });

/** Rollup: anyone may end a game whose clock ran out on a bet or a dealer move. */
export const abortStalledIx = (signer: PublicKey, gameId: bigint) =>
  build('abort_stalled', Buffer.alloc(0), { signer, game: gamePda(gameId) });

export function delegateGameIx(payer: PublicKey, gameId: bigint, validator?: PublicKey) {
  const pda = gamePda(gameId);
  const i = build('delegate_game', u64(gameId), {
    payer, pda,
    buffer_pda: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(pda, DUEL_PROGRAM_ID),
    delegation_record_pda: delegationRecordPdaFromDelegatedAccount(pda),
    delegation_metadata_pda: delegationMetadataPdaFromDelegatedAccount(pda),
    owner_program: DUEL_PROGRAM_ID,
    delegation_program: DELEGATION_PROGRAM_ID,
    system_program: SystemProgram.programId,
  });
  if (validator) i.keys.push({ pubkey: validator, isSigner: false, isWritable: false });
  return i;
}

export const placeBetIx = (signer: PublicKey, gameId: bigint, amount: bigint) =>
  build('place_bet', u64(amount), { signer, game: gamePda(gameId) });

export const commitDeckIx = (signer: PublicKey, gameId: bigint, root: Uint8Array) => {
  if (root.length !== 32) throw new Error('root must be 32 bytes');
  return build('commit_deck', Buffer.from(root), { signer, game: gamePda(gameId) });
};

export const revealCardIx = (signer: PublicKey, gameId: bigint, card: number, salt: Uint8Array, proof: Uint8Array[]) => {
  if (proof.length !== TREE_DEPTH) throw new Error(`proof must have ${TREE_DEPTH} hashes`);
  const len = Buffer.alloc(4); len.writeUInt32LE(proof.length);
  return build('reveal_card', Buffer.concat([Buffer.from([card]), Buffer.from(salt), len, ...proof.map((h) => Buffer.from(h))]), { signer, game: gamePda(gameId) });
};

export const ACTIONS = { hit: 0, stand: 1, double: 2, split: 3 } as const;
export const actIx = (signer: PublicKey, gameId: bigint, action: keyof typeof ACTIONS) =>
  build('act', Buffer.from([ACTIONS[action]]), { signer, game: gamePda(gameId) });

export const timeoutStandIx = (signer: PublicKey, gameId: bigint) =>
  build('timeout_stand', Buffer.alloc(0), { signer, game: gamePda(gameId) });

export const endGameIx = (signer: PublicKey, gameId: bigint, privateDeal = false) => {
  const i = build('end_game', Buffer.alloc(0), {
    signer, game: gamePda(gameId), magic_program: MAGIC_PROGRAM_ID, magic_context: MAGIC_CONTEXT_ID,
  });
  // a private-deal game also returns its seed account, so the deal can be audited afterwards
  if (privateDeal) i.keys.push({ pubkey: dealPda(gameId), isSigner: false, isWritable: true });
  return i;
};

// ---- private dealing (TEE) ----

export const dealPda = (gameId: bigint, programId = DUEL_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([Buffer.from('deal'), u64(gameId)], programId)[0];
export const initDealIx = (payer: PublicKey, gameId: bigint) =>
  build('init_deal', u64(gameId), { payer, game: gamePda(gameId), deal: dealPda(gameId), system_program: SystemProgram.programId });
export function delegateDealIx(payer: PublicKey, gameId: bigint, validator?: PublicKey) {
  const pda = dealPda(gameId);
  const i = build('delegate_deal', u64(gameId), {
    payer, pda,
    buffer_pda: delegateBufferPdaFromDelegatedAccountAndOwnerProgram(pda, DUEL_PROGRAM_ID),
    delegation_record_pda: delegationRecordPdaFromDelegatedAccount(pda),
    delegation_metadata_pda: delegationMetadataPdaFromDelegatedAccount(pda),
    owner_program: DUEL_PROGRAM_ID, delegation_program: DELEGATION_PROGRAM_ID, system_program: SystemProgram.programId,
  });
  if (validator) i.keys.push({ pubkey: validator, isSigner: false, isWritable: false });
  return i;
}
/** Rollup. Must run before `requestSeedIx`. */
export const makePrivateIx = (gameId: bigint) =>
  build('make_private', u64(gameId), {
    deal: dealPda(gameId), permission: permissionPdaFromAccount(dealPda(gameId)), vault: EPHEMERAL_VAULT_ID,
    magic_program: MAGIC_PROGRAM_ID, permission_program: PERMISSION_PROGRAM_ID,
  });
export const requestSeedIx = (payer: PublicKey, gameId: bigint) =>
  build('request_seed', u64(gameId), {
    payer, deal: dealPda(gameId), permission: permissionPdaFromAccount(dealPda(gameId)),
    oracle_queue: new PublicKey('5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc'),
    program_identity: PublicKey.findProgramAddressSync([Buffer.from('identity')], DUEL_PROGRAM_ID)[0],
    vrf_program: VRF_PROGRAM_ID, slot_hashes: SLOT_HASHES, system_program: SystemProgram.programId,
  });
export const startRoundIx = (signer: PublicKey, gameId: bigint) =>
  build('start_round', Buffer.alloc(0), { signer, game: gamePda(gameId), deal: dealPda(gameId) });
export const dealCardIx = (signer: PublicKey, gameId: bigint) =>
  build('deal_card', Buffer.alloc(0), { signer, game: gamePda(gameId), deal: dealPda(gameId) });

/** The seed account: readable on the base layer only after the game has ended and the account was returned. */
export function decodeDeal(data: Uint8Array): { seed: Uint8Array; requested: boolean; ready: boolean } {
  const b = Buffer.from(data);
  if (b.length < 8 + 35) throw new Error('Not a deal account');
  return { seed: new Uint8Array(b.subarray(8, 40)), requested: b[40] === 1, ready: b[41] === 1 };
}

/**
 * The round's deck from the revealed seed. Mirrors `private_deck` in game.rs: a Fisher–Yates shuffle driven by SHA-256.
 * Cards are 0..51 (`cardId` encoding).
 */
export function privateDeck(seed: Uint8Array, gameId: bigint, round: number): number[] {
  const rb = Buffer.alloc(2); rb.writeUInt16LE(round);
  const base = sha256(concatBytes(utf8ToBytes('bjduel/deck/v1'), seed, u64(gameId), rb));
  const deck = Array.from({ length: 52 }, (_, i) => i);
  for (let i = 51; i >= 1; i--) {
    const h = sha256(concatBytes(base, Uint8Array.of(i)));
    const j = Number(Buffer.from(h.subarray(0, 8)).readBigUInt64LE() % BigInt(i + 1));
    [deck[i], deck[j]] = [deck[j]!, deck[i]!];
  }
  return deck;
}

// ---- account decoding (layout asserted by a Rust test) ----

export const STATUS = { waiting: 0, betting: 1, awaitDeck: 2, inRound: 3, finished: 4, settled: 5 } as const;
/** Deck position of the dealer's hole card (revealed only when needed). */
export const HOLE_INDEX = 5;
export const STAGE = { dealing: 0, awaitAction: 1, pendingHit: 2, pendingDouble: 3, pendingSplit: 4, dealerDraw: 5, settled: 6, hole: 7 } as const;
export const OUTCOME = ['bust', 'lose', 'push', 'win', 'blackjack'] as const;

export interface HandState { bet: bigint; payout: bigint; cards: number[]; status: number; doubled: boolean; outcome: (typeof OUTCOME)[number] }
export interface GameState {
  players: PublicKey[]; dealer: PublicKey; bankrolls: bigint[]; bets: bigint[]; minBet: bigint; maxBet: bigint;
  turnDeadline: bigint; gameId: bigint; roundsPlayed: number; maxRounds: number; nextCard: number; status: number;
  betPlaced: boolean[];
  houseFunded: boolean;
  lamportsPerChip: bigint;
  houseStake: bigint;
  sessionKeys: PublicKey[];
  dealerStalled: boolean;
  privateDeal: boolean;
  round: {
    stage: number; turnPlayer: number; dealerCards: number[]; holeRevealed: boolean; dealerBlackjack: boolean;
    players: { chips: bigint; hands: HandState[] }[];
  };
}

const GAME_SIZE = 672;
const ROUND_AT = 8 + 128;

export function decodeGame(data: Uint8Array): GameState {
  const b = Buffer.from(data);
  if (b.length < 8 + GAME_SIZE || !b.subarray(0, 8).equals(Buffer.from(idl.accounts.find((a) => a.name.endsWith('::Game'))!.discriminator))) {
    throw new Error('Not a bj-duel Game account');
  }
  const o = 8;
  const pk = (at: number) => new PublicKey(b.subarray(o + at, o + at + 32));
  const r = (at: number) => ROUND_AT + at;
  const hand = (base: number): HandState => {
    const n = b[base + 28]!;
    return {
      bet: b.readBigUInt64LE(base), payout: b.readBigUInt64LE(base + 8),
      cards: [...b.subarray(base + 16, base + 16 + n)], status: b[base + 29]!, doubled: b[base + 30] === 1,
      outcome: OUTCOME[b[base + 32]!]!,
    };
  };
  const player = (i: number) => {
    const base = r(i * 176);
    const nh = b[base + 168]!;
    return { chips: b.readBigUInt64LE(base), hands: Array.from({ length: nh }, (_, h) => hand(base + 8 + h * 40)) };
  };
  const rb = r(352);
  const dn = b[rb + 12]!;
  return {
    players: [pk(0), pk(32)], dealer: pk(64),
    bankrolls: [b.readBigUInt64LE(o + 504), b.readBigUInt64LE(o + 512)],
    bets: [b.readBigUInt64LE(o + 520), b.readBigUInt64LE(o + 528)],
    minBet: b.readBigUInt64LE(o + 536), maxBet: b.readBigUInt64LE(o + 544),
    turnDeadline: b.readBigInt64LE(o + 552), gameId: b.readBigUInt64LE(o + 560),
    roundsPlayed: b.readUInt16LE(o + 568), maxRounds: b.readUInt16LE(o + 570),
    nextCard: b[o + 572]!, status: b[o + 573]!, betPlaced: [b[o + 574] === 1, b[o + 575] === 1],
    houseFunded: b[o + 576] === 1, lamportsPerChip: b.readBigUInt64LE(o + 584), houseStake: b.readBigUInt64LE(o + 592),
    sessionKeys: [pk(600), pk(632)], dealerStalled: b[o + 664] === 1, privateDeal: b[o + 666] === 1,
    round: {
      stage: b[rb + 14]!, turnPlayer: b[rb + 15]!, dealerCards: [...b.subarray(rb, rb + dn)],
      holeRevealed: b[rb + 13] === 1, dealerBlackjack: b[rb + 18] === 1,
      players: [player(0), player(1)],
    },
  };
}

/**
 * Audit a finished private-deal game: the cards on the table in the last round must be exactly the deck positions
 * that the revealed seed derives (positions 0..n in order; position 5, the hole card, only if it was drawn).
 */
export function lastRoundMatchesSeed(g: GameState, seed: Uint8Array): boolean {
  const r = g.round;
  const dealt = [...r.dealerCards, ...r.players.flatMap((p) => p.hands.flatMap((h) => h.cards))];
  const deck = privateDeck(seed, g.gameId, g.roundsPlayed - 1);
  const holeDrawn = r.dealerCards.length >= 2;
  const positions = Array.from({ length: dealt.length + (holeDrawn ? 0 : 1) }, (_, i) => i).filter((i) => holeDrawn || i !== HOLE_INDEX);
  const sort = (a: number[]) => [...a].sort((x, y) => x - y).join(',');
  return sort(dealt) === sort(positions.map((i) => deck[i]!));
}
