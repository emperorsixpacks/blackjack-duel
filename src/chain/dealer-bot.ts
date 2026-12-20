import { Connection, Keypair, Transaction, type TransactionInstruction } from '@solana/web3.js';
import type { FairSession } from '../fair/session.js';
import { abortStalledIx, decodeGame, DUEL_PROGRAM_ID, endGameIx, gamePda, settleIx, STATUS, type GameState } from './duel.js';
import { nextDealerMove } from './duel-dealer.js';

export interface DealerBotOptions {
  base: Connection;
  er: Connection;
  /** The game's dealer key. It can only commit/reveal, stand for stalled players, abort, end and settle. */
  dealer: Keypair;
  gameId: bigint;
  /** Source of the round decks and salts. Not needed for private-deal games: the dealer holds no secret there. */
  fair?: FairSession;
  pollMs?: number;
  onEvent?: (e: string, g?: GameState) => void;
  signal?: AbortSignal;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function sendTx(conn: Connection, ixs: TransactionInstruction[], signer: Keypair): Promise<string> {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  tx.sign(signer);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  for (let i = 0; i < 80; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`transaction failed: ${JSON.stringify(st.err)}`);
    if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return sig;
    await sleep(250);
  }
  throw new Error('transaction not confirmed');
}

/**
 * The server-side dealer for one on-chain game. Call it once the game is delegated. It drives the rollup until
 * the game is finished (committing decks, revealing cards, standing for stalled players, aborting stalls),
 * then undelegates it and pays everyone out on the base layer. It never touches bets, actions or balances.
 * Resolves with the final base-layer state.
 */
export async function runDealerBot(o: DealerBotOptions): Promise<GameState> {
  const poll = o.pollMs ?? 400;
  const ev = (e: string, g?: GameState) => o.onEvent?.(e, g);
  const readEr = async () => {
    const a = await o.er.getAccountInfo(gamePda(o.gameId), 'confirmed');
    return a ? decodeGame(a.data) : null;
  };
  let lastRounds = -1;
  let privateDeal = false;
  for (;;) {
    if (o.signal?.aborted) throw new Error('dealer bot stopped');
    const g = await readEr();
    if (!g) { await sleep(poll); continue; }
    if (g.roundsPlayed !== lastRounds) { lastRounds = g.roundsPlayed; ev(`round ${g.roundsPlayed}`, g); }
    const now = Math.floor(Date.now() / 1000);
    privateDeal = g.privateDeal;
    if (g.status === STATUS.finished) break;
    let ix: TransactionInstruction | null = null;
    if (g.status === STATUS.waiting) { await sleep(poll); continue; }
    ix = nextDealerMove(g, { signer: o.dealer.publicKey, fair: o.fair, nowSec: now });
    // A missing bet is the one stall the dealer move function does not cover: end it once the clock runs out.
    if (!ix && g.status === STATUS.betting && BigInt(now) >= g.turnDeadline + 2n) ix = abortStalledIx(o.dealer.publicKey, o.gameId);
    if (ix) {
      try { await sendTx(o.er, [ix], o.dealer); } catch (e) { ev(`move failed (will retry): ${(e as Error).message}`, g); }
    } else await sleep(poll);
  }

  await sendTx(o.er, [endGameIx(o.dealer.publicKey, o.gameId, privateDeal)], o.dealer);
  ev('committing and undelegating');
  let final: GameState | null = null;
  for (let i = 0; i < 90 && !final; i++) {
    const a = await o.base.getAccountInfo(gamePda(o.gameId), 'confirmed');
    if (a?.owner.equals(DUEL_PROGRAM_ID)) final = decodeGame(a.data);
    else await sleep(1000);
  }
  if (!final) throw new Error('game did not return to the base layer');
  await sendTx(o.base, [settleIx(o.dealer.publicKey, o.gameId, final)], o.dealer);
  ev('settled', final);
  return final;
}
