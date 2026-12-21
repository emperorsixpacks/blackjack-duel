import pg from 'pg';

/** What the service must remember to pick a game back up after a restart. */
export interface RunRecord {
  gameId: string;
  status: 'running' | 'done' | 'error';
  /** The private seed was delegated, made private and requested (so a resumed run must not redo it). */
  setupDone: boolean;
  message?: string | null;
}

export interface RunStore {
  put(r: RunRecord): Promise<void>;
  running(): Promise<RunRecord[]>;
  close(): Promise<void>;
}

export class MemoryStore implements RunStore {
  private rows = new Map<string, RunRecord>();
  async put(r: RunRecord) { this.rows.set(r.gameId, { ...r }); }
  async running() { return [...this.rows.values()].filter((r) => r.status === 'running'); }
  async close() {}
}

/** Postgres. Creates its table on first use. Holds public game ids and flags only, never keys or seeds. */
export class PgStore implements RunStore {
  private pool: pg.Pool;
  private ready: Promise<unknown>;
  constructor(url: string) {
    // Render's managed Postgres needs TLS on external URLs; internal URLs work with or without it.
    this.pool = new pg.Pool({ connectionString: url, max: 4, ssl: /sslmode=disable|localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
    this.ready = this.pool.query(`create table if not exists chain_runs (
      game_id text primary key, status text not null, setup_done boolean not null default false,
      message text, updated_at timestamptz not null default now())`);
  }
  async put(r: RunRecord) {
    await this.ready;
    await this.pool.query(
      `insert into chain_runs (game_id, status, setup_done, message) values ($1,$2,$3,$4)
       on conflict (game_id) do update set status=$2, setup_done=$3, message=$4, updated_at=now()`,
      [r.gameId, r.status, r.setupDone, r.message ?? null]);
  }
  async running() {
    await this.ready;
    const { rows } = await this.pool.query(`select game_id, status, setup_done, message from chain_runs where status='running'`);
    return rows.map((x) => ({ gameId: x.game_id as string, status: 'running' as const, setupDone: x.setup_done as boolean, message: x.message as string | null }));
  }
  async close() { await this.pool.end(); }
}
