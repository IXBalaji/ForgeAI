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
 * - A session's locks vanish when its connection ends (`Client.end()`,
 *   `PoolClient.release(true)`, `Pool.end()`). Releasing a pooled client back
 *   to the pool keeps the session (and its locks) alive, as in real `pg`.
 *
 * Usage: `vi.mock("pg", async () => (await import("<path>/fake-pg.js")).fakePgModule)`.
 */

interface Session {
  id: number;
  ended: boolean;
}

const owners = new Map<string, { session: Session; count: number }>();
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

export function isKeyLocked(key: number | string): boolean {
  return owners.has(String(key));
}

function endSession(session: Session): void {
  session.ended = true;
  for (const [key, owner] of owners) {
    if (owner.session === session) owners.delete(key);
  }
}

function runQuery(session: Session, text: string, params: unknown[] = []) {
  if (session.ended) throw new Error("Client was closed and is not queryable");
  fakePgStats.queries++;
  if (/from pg_locks/i.test(text)) {
    const [classid, objid] = params.map(Number);
    const held = [...owners.keys()].some((k) => {
      const u = BigInt.asUintN(64, BigInt(k));
      return Number(u >> BigInt(32)) === classid && Number(u & BigInt(0xffffffff)) === objid;
    });
    return { rows: held ? [{ "?column?": 1 }] : [] };
  }
  const key = String(params[0]);
  if (/pg_try_advisory_lock/i.test(text)) {
    fakePgStats.tryLocks++;
    const owner = owners.get(key);
    if (!owner) {
      owners.set(key, { session, count: 1 });
      return { rows: [{ locked: true }] };
    }
    if (owner.session === session) {
      owner.count++;
      return { rows: [{ locked: true }] };
    }
    return { rows: [{ locked: false }] };
  }
  if (/pg_advisory_unlock/i.test(text)) {
    const owner = owners.get(key);
    if (!owner || owner.session !== session) return { rows: [{ unlocked: false }] };
    owner.count--;
    if (owner.count === 0) owners.delete(key);
    return { rows: [{ unlocked: true }] };
  }
  return { rows: [] };
}

class FakeClient {
  private session: Session = { id: nextSessionId++, ended: false };
  constructor(public readonly config?: unknown) {}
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
    const session = this.idle.pop() ?? { id: nextSessionId++, ended: false };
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
