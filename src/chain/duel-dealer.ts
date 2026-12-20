import { PublicKey, type TransactionInstruction } from '@solana/web3.js';
import type { FairSession } from '../fair/session.js';
import { cardCommitment, cardId, commitDeckIx, merkleProof, merkleRoot, revealCardIx, STAGE, STATUS, timeoutStandIx, type GameState } from './duel.js';

/**
 * The dealer's whole job, as a pure function of on-chain state: what (if anything) should it send next?
 * It can only do three things: commit the round's deck (as one Merkle root), reveal the next committed card, or stand for a stalled
 * player. It cannot touch bets, actions or balances: the program enforces that.
 */
export function nextDealerMove(
  g: GameState,
  o: { signer: PublicKey; fair: FairSession; nowSec: number },
): TransactionInstruction | null {
  if (!g.dealer.equals(o.signer)) throw new Error('signer is not this game\'s dealer');
  const round = g.roundsPlayed;
  const leaves = () => o.fair.deckFor(round).map((c, i) => cardCommitment(g.gameId, round, i, cardId(c), o.fair.saltFor(round, i)));

  if (g.status === STATUS.awaitDeck) {
    return commitDeckIx(o.signer, g.gameId, merkleRoot(leaves()));
  }

  if (g.status === STATUS.inRound) {
    const s = g.round.stage;
    const needsCard = s === STAGE.dealing || s === STAGE.pendingHit || s === STAGE.pendingDouble || s === STAGE.pendingSplit || s === STAGE.dealerDraw;
    if (needsCard) {
      const card = o.fair.deckFor(round)[g.nextCard]!;
      return revealCardIx(o.signer, g.gameId, cardId(card), o.fair.saltFor(round, g.nextCard), merkleProof(leaves(), g.nextCard));
    }
    if (s === STAGE.awaitAction && BigInt(o.nowSec) >= g.turnDeadline) return timeoutStandIx(o.signer, g.gameId);
  }
  return null;
}
