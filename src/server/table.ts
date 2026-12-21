import type { Card } from '../cards.js';
import type { FairSession } from '../fair/session.js';
import type { Transcript } from '../fair/verify.js';
import {
  act, createMatch, maxBetFor, startNextRound, type MatchSettings, type MatchState,
} from '../match.js';
import { type Action, type ActionType, legalActions, type RoundResult } from '../round.js';
import type { PlayerView, RoundView, TablePhase, TableView } from './protocol.js';

export class TableError extends Error {}

export interface TableOptions {
  code: string;
  /** Produces the ordered deck for each round. This is the seam for VRF (Project 4). */
  newDeck?: (roundIndex: number) => readonly Card[];
  /** Provably fair decks (commit–reveal + VRF). Takes precedence over `newDeck`. */
  fair?: FairSession;
  /** Defaults: 2 seats, 1000 chips, 10 rounds, bets 10–100. */
  match?: Partial<MatchSettings>;
  betMs?: number;
  turnMs?: number;
  /** How long a disconnected player has to come back before forfeiting. */
  abandonMs?: number;
  /** Called after every broadcast with a spectator view (what the dealer is allowed to know). */
  onView?: (view: TableView) => void;
}

type Send = (view: TableView) => void;

interface Seat {
  id: string;
  name: string;
  token: string;
  send: Send | null;
  bet: number | null;
  abandonTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_SETTINGS: MatchSettings = { bankroll: 1000, maxRounds: 10, minBet: 10, maxBet: 100 };

/**
 * One duel table. Server-authoritative: clients can only call join / bet / act, and every
 * decision is validated by the engine. Timers keep a stalled or absent player from freezing the table.
 */
export class Table {
  readonly code: string;
  private readonly seats: Seat[] = [];
  private readonly settings: MatchSettings;
  private readonly betMs: number;
  private readonly turnMs: number;
  private readonly abandonMs: number;
  private match: MatchState | null = null;
  private phase: TablePhase = 'waiting';
  private forfeitWinner: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private deadline: number | null = null;
  private dealerLine: TableView['dealerLine'] = null;
  private aborted = false;
  private rounds: Transcript['rounds'] = [];
  private current: { bets: Record<string, number>; actions: Action[] } | null = null;

  constructor(private readonly opts: TableOptions) {
    this.code = opts.code;
    this.settings = { ...DEFAULT_SETTINGS, ...opts.match };
    this.betMs = opts.betMs ?? 20_000;
    this.turnMs = opts.turnMs ?? 20_000;
    this.abandonMs = opts.abandonMs ?? 60_000;
  }

  // ---- seating & connections ----

  /** Seats a player and binds their connection before the match can start. */
  join(name: string, send: Send): { playerId: string; token: string } {
    if (this.seats.length >= 2) throw new TableError('Table is full');
    const seat: Seat = {
      id: `p${this.seats.length + 1}`,
      name: name.trim().slice(0, 24) || 'Player',
      token: crypto.randomUUID(),
      send,
      bet: null,
      abandonTimer: null,
    };
    this.seats.push(seat);
    if (this.seats.length === 2) {
      if (this.opts.fair && !this.opts.fair.isReady) {
        this.phase = 'preparing';
        this.opts.fair.whenReady().then(
          () => { this.startMatch(); this.broadcast(); },
          () => { this.aborted = true; this.phase = 'finished'; this.finishFair(); this.broadcast(); },
        );
      } else this.startMatch();
    }
    this.broadcast();
    return { playerId: seat.id, token: seat.token };
  }

  /** Bind a live connection to a seat. Returns the seat id, or null if the token is wrong. */
  attach(token: string, send: Send): string | null {
    const seat = this.seats.find((s) => s.token === token);
    if (!seat) return null;
    seat.send = send;
    if (seat.abandonTimer) clearTimeout(seat.abandonTimer);
    seat.abandonTimer = null;
    this.broadcast();
    return seat.id;
  }

  /** `send` must be the function passed to attach, so a stale socket cannot detach a newer one. */
  detach(playerId: string, send: Send): void {
    const seat = this.seat(playerId);
    if (seat.send !== send) return;
    seat.send = null;
    if (this.phase !== 'finished') {
      seat.abandonTimer = setTimeout(() => this.forfeit(seat.id), this.abandonMs);
    }
    // An absent player never stalls the table: decide for them now.
    if (this.phase === 'betting') this.autoBetAbsent();
    else if (this.phase === 'playing') this.autoStandIfAbsent();
    this.broadcast();
  }

  // ---- player decisions ----

  placeBet(playerId: string, amount: number): void {
    if (this.phase !== 'betting' || !this.match) throw new TableError('Not accepting bets');
    const seat = this.seat(playerId);
    if (seat.bet !== null) throw new TableError('Bet already placed');
    if (!Number.isInteger(amount) || amount < this.settings.minBet || amount > maxBetFor(this.match, playerId)) {
      throw new TableError(`Bet must be a whole number from ${this.settings.minBet} to ${maxBetFor(this.match, playerId)}`);
    }
    seat.bet = amount;
    this.maybeStartRound();
    this.broadcast();
  }

  act(playerId: string, type: ActionType): void {
    this.seat(playerId);
    if (this.phase !== 'playing' || !this.match?.round) throw new TableError('No hand in progress');
    const round = this.match.round;
    if (round.players[round.turn!.player]!.id !== playerId) throw new TableError('Not your turn');
    if (!legalActions(round, playerId).includes(type)) throw new TableError(`Cannot ${type} right now`);
    this.apply(playerId, type);
    this.broadcast();
  }

  // ---- views ----

  view(viewerId: string): TableView {
    const m = this.match;
    const round = m?.round ?? null;
    const players: PlayerView[] = this.seats.map((s) => ({
      id: s.id,
      name: s.name,
      connected: s.send !== null,
      bankroll: m?.bankrolls[s.id] ?? this.settings.bankroll,
      hasBet: s.bet !== null,
    }));

    let roundView: RoundView | null = null;
    if (round) {
      const d = round.dealer;
      roundView = {
        phase: round.phase,
        dealer: d.cards.map((c, i) => (i === 1 && !d.holeRevealed ? null : c)),
        players: round.players.map((p) => ({
          id: p.id,
          hands: p.hands.map((h) => ({ cards: h.cards, bet: h.bet, doubled: h.doubled, status: h.status })),
        })),
        turn: round.turn ? { playerId: round.players[round.turn.player]!.id, handIndex: round.turn.hand } : null,
        result: round.result,
      };
    }

    return {
      code: this.code,
      you: viewerId,
      phase: this.phase,
      players,
      roundsPlayed: m?.roundsPlayed ?? 0,
      maxRounds: this.settings.maxRounds,
      minBet: this.settings.minBet,
      maxBet: this.settings.maxBet,
      round: roundView,
      legalActions: this.phase === 'playing' && round ? legalActions(round, viewerId) : [],
      deadline: this.deadline,
      fairness: this.opts.fair?.public() ?? null,
      dealerLine: this.dealerLine,
      outcome: this.outcome(),
    };
  }

  // ---- internals ----

  private seat(id: string): Seat {
    const s = this.seats.find((x) => x.id === id);
    if (!s) throw new TableError('Unknown player');
    return s;
  }

  /** The full verifiable record. Only available once the match is over (the secret is then public). */
  transcript(): Transcript {
    const fair = this.opts.fair?.public();
    if (this.phase !== 'finished' || !fair?.vrf || !fair.reveal) throw new TableError('Transcript not available');
    return {
      version: 1,
      matchId: fair.matchId,
      commitment: fair.commitment,
      vrf: fair.vrf,
      secret: fair.reveal,
      settings: this.settings,
      players: this.seats.map((s) => ({ id: s.id })),
      rounds: this.rounds,
      finalBankrolls: this.forfeitWinner || !this.match?.outcome ? null : this.match.outcome.bankrolls,
    };
  }

  private finishFair(): void {
    this.opts.fair?.finish();
  }

  private outcome(): TableView['outcome'] {
    if (this.aborted) return { winners: [], bankrolls: {}, reason: 'aborted' };
    if (this.forfeitWinner && this.match) {
      return { winners: [this.forfeitWinner], bankrolls: { ...this.match.bankrolls }, reason: 'forfeit' };
    }
    return this.match?.outcome ? { ...this.match.outcome, reason: 'complete' } : null;
  }

  private broadcast(): void {
    for (const s of this.seats) s.send?.(this.view(s.id));
    this.opts.onView?.(this.view('spectator'));
  }

  /** Dealer speech. Display-only: it changes no game state. */
  say(text: string): void {
    this.dealerLine = { seq: (this.dealerLine?.seq ?? 0) + 1, text };
    for (const s of this.seats) s.send?.(this.view(s.id));
  }

  private startMatch(): void {
    this.match = createMatch({
      players: this.seats.map((s) => ({ id: s.id, bankroll: this.settings.bankroll })),
      maxRounds: this.settings.maxRounds,
      minBet: this.settings.minBet,
      maxBet: this.settings.maxBet,
    });
    this.afterMatchChange();
  }

  private setTimer(ms: number | null, fn?: () => void): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.deadline = null;
    if (ms === null || !fn) return;
    this.deadline = Date.now() + ms;
    const fire = () => {
      // Nobody is watching: hold the table (abandon timers will forfeit it) and look again later.
      if (!this.anyoneHere()) {
        this.timer = setTimeout(fire, ms);
        return;
      }
      fn();
      this.broadcast();
    };
    this.timer = setTimeout(fire, ms);
  }

  /** Move the table to whatever phase the match is now in. */
  private afterMatchChange(): void {
    const m = this.match!;
    const done = m.history.length;
    if (done > this.rounds.length && this.current) {
      this.rounds.push({ ...this.current, result: m.history[done - 1]! as RoundResult });
      this.current = null;
    }
    if (m.status === 'finished') {
      this.phase = 'finished';
      this.finishFair();
      this.setTimer(null);
    } else if (m.status === 'awaitingBets') {
      this.phase = 'betting';
      for (const s of this.seats) s.bet = null;
      this.setTimer(this.betMs, () => this.autoBet(true));
      this.autoBetAbsent();
    } else {
      this.phase = 'playing';
      this.armTurn();
    }
  }

  private autoBetAbsent(): void {
    this.autoBet(false);
  }

  /** With nobody connected the table just waits (and the abandon timers forfeit it). */
  private anyoneHere(): boolean {
    return this.seats.some((s) => s.send !== null);
  }

  /** Fill in minimum bets for absent players (or for everyone, when the timer expired). */
  private autoBet(everyone: boolean): void {
    if (this.phase !== 'betting' || (!everyone && !this.anyoneHere())) return;
    for (const s of this.seats) if (s.bet === null && (everyone || s.send === null)) s.bet = this.settings.minBet;
    this.maybeStartRound();
  }

  private maybeStartRound(): void {
    if (this.phase !== 'betting' || this.seats.some((s) => s.bet === null)) return;
    const bets = Object.fromEntries(this.seats.map((s) => [s.id, s.bet!]));
    const index = this.rounds.length;
    const deck = this.opts.fair ? this.opts.fair.deckFor(index) : this.opts.newDeck?.(index);
    if (!deck) throw new Error('Table needs `fair` or `newDeck`');
    this.current = { bets, actions: [] };
    this.match = startNextRound(this.match!, bets, deck);
    this.afterMatchChange();
  }

  private armTurn(): void {
    const round = this.match!.round!;
    const id = round.players[round.turn!.player]!.id;
    this.setTimer(this.turnMs, () => this.apply(id, 'stand'));
    this.autoStandIfAbsent();
  }

  private autoStandIfAbsent(): void {
    if (this.phase !== 'playing' || !this.anyoneHere()) return;
    const round = this.match!.round!;
    const id = round.players[round.turn!.player]!.id;
    if (this.seat(id).send === null) this.apply(id, 'stand');
  }

  private apply(playerId: string, type: ActionType): void {
    this.current?.actions.push({ playerId, type });
    this.match = act(this.match!, { playerId, type });
    this.afterMatchChange();
  }

  private forfeit(loserId: string): void {
    if (this.phase === 'finished') return;
    const other = this.seats.find((s) => s.id !== loserId);
    if (!other) { // nobody ever joined and the creator left: just close the table
      this.phase = 'finished';
      this.setTimer(null);
      return;
    }
    this.forfeitWinner = other.id;
    this.phase = 'finished';
    this.finishFair();
    this.setTimer(null);
    this.broadcast();
  }
}
