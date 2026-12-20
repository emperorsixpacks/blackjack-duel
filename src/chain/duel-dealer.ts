import { PublicKey, type TransactionInstruction } from '@solana/web3.js';
import type { FairSession } from '../fair/session.js';
import { HOLE_INDEX, cardCommitment, cardId, commitDeckIx, merkleProof, merkleRoot, revealCardIx, STAGE, STATUS, timeoutStandIx, type GameState } from './duel.js';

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
    const needsCard = s === STAGE.dealing || s === STAGE.pendingHit || s === STAGE.pendingDouble || s === STAGE.pendingSplit || s === STAGE.dealerDraw || s === STAGE.hole;
    if (needsCard) {
      // The hole card is deck position 5 and is only revealed when needed; everything else is drawn in order.
      const index = s === STAGE.hole ? HOLE_INDEX : g.nextCard;
      const card = o.fair.deckFor(round)[index]!;
      return revealCardIx(o.signer, g.gameId, cardId(card), o.fair.saltFor(round, index), merkleProof(leaves(), index));
    }
    if (s === STAGE.awaitAction && BigInt(o.nowSec) >= g.turnDeadline) return timeoutStandIx(o.signer, g.gameId);
  }
  return null;
}
