import type { PublicFairness } from '../fair/session.js';
import type { Transcript } from '../fair/verify.js';
import type { Card } from '../cards.js';
import type { ActionType, HandStatus, RoundResult } from '../round.js';

export type ClientMessage =
  | { t: 'create'; name: string }
  | { t: 'join'; code: string; name: string }
  | { t: 'reconnect'; code: string; token: string }
  | { t: 'bet'; amount: number }
  | { t: 'action'; action: ActionType }
  /** Free text to the dealer. Never executed: it can only come back as a suggestion. */
  | { t: 'say'; text: string }
  /** Ask for the verifiable record of a finished match. */
  | { t: 'transcript' };

export type ServerMessage =
  | { t: 'joined'; code: string; playerId: string; token: string }
  | { t: 'state'; view: TableView }
  | { t: 'suggestion'; reply: string; intent: Intent | null }
  | { t: 'transcript'; transcript: Transcript }
  | { t: 'error'; message: string };

/** What the dealer thinks the player meant. The player must send the real message to act. */
export type Intent = { kind: 'action'; action: ActionType } | { kind: 'bet'; amount: number };

export type TablePhase = 'waiting' | 'preparing' | 'betting' | 'playing' | 'finished';

export interface PlayerView {
  id: string;
  name: string;
  connected: boolean;
  bankroll: number;
  hasBet: boolean;
}

export interface HandView {
  cards: Card[];
  bet: number;
  doubled: boolean;
  status: HandStatus;
}

/** Everything a client may know about a round. The shoe and the hole card (until revealed) are never included. */
export interface RoundView {
  phase: 'playerTurns' | 'settled';
  /** `null` marks the face-down hole card. */
  dealer: (Card | null)[];
  players: { id: string; hands: HandView[] }[];
  turn: { playerId: string; handIndex: number } | null;
  result: RoundResult | null;
}

export interface TableView {
  code: string;
  you: string;
  phase: TablePhase;
  players: PlayerView[];
  roundsPlayed: number;
  maxRounds: number;
  minBet: number;
  maxBet: number;
  round: RoundView | null;
  /** Actions the viewer may take right now. */
  legalActions: ActionType[];
  /** Epoch ms when the current bet/turn timer fires, if any. */
  deadline: number | null;
  /** Latest thing the dealer said; `seq` increases with every new line. */
  dealerLine: { seq: number; text: string } | null;
  outcome: { winners: string[]; bankrolls: Record<string, number>; reason: 'complete' | 'forfeit' | 'aborted' } | null;
  /** Commit–reveal + VRF data for verifying the deck. Null when fairness is not enabled. */
  fairness: PublicFairness | null;
}
