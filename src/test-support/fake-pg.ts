/**
 * Test-only fake of the `pg` module that models Postgres session-level
 * advisory-lock semantics in memory (no database connection):
 *
 * - `pg_try_advisory_lock(key)` succeeds when the key is free or already held
 *   by the same session (re-entrant, counted), else returns false.
 * - `pg_advisory_unlock(key)` releases one hold of the calling session.
 * - `select 1 from pg_locks where locktype = 'advisory' and classid = $1 and
 *   objid = $2 ...` returns one row when the bigint key whose high/low 32 bits
 *   are ($1, $2) is held — a read-only probe, as in Postgres.
 * - Locks are per database (taken from the config's connectionString path).
 *   The pg_locks probe is cluster-wide unless the query filters on
 *   `database = (select oid from pg_database where datname = current_database())`.
 * - A session's locks vanish when its connection ends (`Client.end()`,
 *   `PoolClient.release(true)`, `Pool.end()`). Releasing a pooled client back
 *   to the pool keeps the session (and its locks) alive, as in real `pg`.
 *
 * Usage: `vi.mock("pg", async () => (await import("<path>/fake-pg.js")).fakePgModule)`.
 */

interface Session {
  id: number;
  ended: boolean;
  /** Database the connection is attached to (advisory locks are per database). */
  database: string;
}

/** Lock owners keyed by `${database}|${key}`. */
const owners = new Map<string, { session: Session; count: number; database: string; key: string }>();
let nextSessionId = 1;

/** Number of `query` calls that hit the fake (for "never touched the DB" assertions). */
export const fakePgStats = { queries: 0, connects: 0, tryLocks: 0, failConnect: false };

export function resetFakePg(): void {
  owners.clear();
  fakePgStats.queries = 0;
  fakePgStats.connects = 0;
  fakePgStats.tryLocks = 0;
  fakePgStats.failConnect = false;
}

/** True when `key` is held in `database`, or in any database when omitted. */
export function isKeyLocked(key: number | string, database?: string): boolean {
  return [...owners.values()].some((o) => o.key === String(key) && (database === undefined || o.database === database));
}

/** Database name from a `{ connectionString }` config (URL path); "default" otherwise. */
function databaseOf(config: unknown): string {
  const cs = (config as { connectionString?: string } | undefined)?.connectionString;
  if (!cs) return "default";
  try {
    return decodeURIComponent(new URL(cs).pathname.replace(/^\//, "")) || "default";
  } catch {
    return "default";
  }
}

function newSession(config: unknown): Session {
  return { id: nextSessionId++, ended: false, database: databaseOf(config) };
}

function endSession(session: Session): void {
  session.ended = true;
  for (const [k, owner] of owners) {
    if (owner.session === session) owners.delete(k);
  }
}

function runQuery(session: Session, text: string, params: unknown[] = []) {
  if (session.ended) throw new Error("Client was closed and is not queryable");
  fakePgStats.queries++;
  if (/from pg_locks/i.test(text)) {
    // pg_locks is cluster-wide: only a `database = ... current_database()` filter
    // limits the probe to the session's own database.
    const sameDbOnly = /database\s*=\s*\(\s*select oid from pg_database where datname = current_database\(\)\s*\)/i.test(text);
    const [classid, objid] = params.map(Number);
    const held = [...owners.values()].some((o) => {
      if (sameDbOnly && o.database !== session.database) return false;
      const u = BigInt.asUintN(64, BigInt(o.key));
      return Number(u >> BigInt(32)) === classid && Number(u & BigInt(0xffffffff)) === objid;
    });
    return { rows: held ? [{ "?column?": 1 }] : [] };
  }
  const key = String(params[0]);
  const slot = `${session.database}|${key}`;
  if (/pg_try_advisory_lock/i.test(text)) {
    fakePgStats.tryLocks++;
    const owner = owners.get(slot);
    if (!owner) {
      owners.set(slot, { session, count: 1, database: session.database, key });
      return { rows: [{ locked: true }] };
    }
    if (owner.session === session) {
      owner.count++;
      return { rows: [{ locked: true }] };
    }
    return { rows: [{ locked: false }] };
  }
  if (/pg_advisory_unlock/i.test(text)) {
    const owner = owners.get(slot);
    if (!owner || owner.session !== session) return { rows: [{ unlocked: false }] };
    owner.count--;
    if (owner.count === 0) owners.delete(slot);
    return { rows: [{ unlocked: true }] };
  }
  return { rows: [] };
}

class FakeClient {
  private session: Session;
  constructor(public readonly config?: unknown) {
    this.session = newSession(config);
  }
  on(): this {
    return this;
  }
  async connect(): Promise<void> {
    fakePgStats.connects++;
    if (fakePgStats.failConnect) throw new Error("connect ECONNREFUSED (fake)");
  }
  async query(text: string, params?: unknown[]) {
    return runQuery(this.session, text, params);
  }
  async end(): Promise<void> {
    endSession(this.session);
  }
}

class FakePool {
  private idle: Session[] = [];
  private all: Session[] = [];
  constructor(public readonly config?: unknown) {}
  on(): this {
    return this;
  }
  async connect() {
    fakePgStats.connects++;
    if (fakePgStats.failConnect) throw new Error("connect ECONNREFUSED (fake)");
    const session = this.idle.pop() ?? newSession(this.config);
    if (!this.all.includes(session)) this.all.push(session);
    let released = false;
    return {
      query: async (text: string, params?: unknown[]) => runQuery(session, text, params),
      release: (destroy?: boolean | Error) => {
        if (released) throw new Error("Release called on client which has already been released to the pool.");
        released = true;
        if (destroy) endSession(session);
        else this.idle.push(session);
      },
    };
  }
  async query(text: string, params?: unknown[]) {
    const client = await this.connect();
    try {
      return await client.query(text, params);
    } finally {
      client.release();
    }
  }
  async end(): Promise<void> {
    for (const s of this.all) endSession(s);
    this.idle = [];
  }
}

export const fakePgModule = {
  Client: FakeClient,
  Pool: FakePool,
  default: { Client: FakeClient, Pool: FakePool },
};
