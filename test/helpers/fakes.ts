// Test doubles for the Worker's bindings: a D1 on node:sqlite (with D1's
// 100-bound-parameter cap) and an in-memory Durable Object namespace.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { SCHEMA } from "../../src/db/schema";
import type { Env } from "../../src/env";
import { Delivery } from "../../src/scheduler/delivery";

/** D1 rejects statements with more bound parameters than this. */
const D1_PARAM_LIMIT = 100;

type Result = { results: unknown[]; success: true; meta: { changes: number } };

class FakeStatement {
  constructor(
    private db: FakeD1,
    readonly sql: string,
    readonly params: unknown[] = [],
  ) {}
  bind(...params: unknown[]) {
    return new FakeStatement(this.db, this.sql, params);
  }
  async first<T>(col?: string): Promise<T | null> {
    const row = (this.db.exec(this) as Result).results[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return (col ? row[col] : row) as T;
  }
  async all<T>() {
    return this.db.exec(this) as Result & { results: T[] };
  }
  async run() {
    return this.db.exec(this);
  }
}

export class FakeD1 {
  readonly sqlite = new DatabaseSync(":memory:");
  /** Every statement executed (SQL and JSON params), for asserting query counts. */
  readonly log: string[] = [];
  /** Throw from the next statement whose SQL matches. */
  failNext: RegExp | null = null;
  /** Runs before each statement (to inject a concurrent writer at an exact point). */
  beforeExec: ((sql: string) => void) | null = null;

  constructor() {
    this.sqlite.exec(SCHEMA);
  }

  prepare(sql: string) {
    return new FakeStatement(this, sql);
  }

  exec(s: FakeStatement): Result {
    this.log.push(`${s.sql} ${JSON.stringify(s.params)}`);
    this.beforeExec?.(s.sql);
    if (this.failNext?.test(s.sql)) {
      this.failNext = null;
      throw new Error("D1_ERROR: simulated outage");
    }
    if (s.params.length > D1_PARAM_LIMIT) throw new Error("D1_ERROR: too many SQL variables");
    for (const p of s.params) if (p === undefined) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported");
    const stmt = this.sqlite.prepare(s.sql);
    const params = s.params as SQLInputValue[];
    if (/^\s*(SELECT|WITH)\b/i.test(s.sql) || /\bRETURNING\b/i.test(s.sql)) {
      const results = stmt.all(...params).map((r) => ({ ...r }));
      const changes = Number((this.sqlite.prepare("SELECT changes() AS n").get() as { n: number }).n);
      return { results, success: true, meta: { changes: /^\s*SELECT/i.test(s.sql) ? 0 : changes } };
    }
    const r = stmt.run(...params);
    return { results: [], success: true, meta: { changes: Number(r.changes) } };
  }

  async batch(stmts: FakeStatement[]): Promise<Result[]> {
    this.sqlite.exec("BEGIN");
    try {
      const out = stmts.map((s) => this.exec(s));
      this.sqlite.exec("COMMIT");
      return out;
    } catch (e) {
      this.sqlite.exec("ROLLBACK");
      throw e;
    }
  }

  rows<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.sqlite.prepare(sql).all(...params).map((r) => ({ ...r })) as T[];
  }
}

/** Minimal DurableObjectState: KV storage, one alarm, blockConcurrencyWhile as a mutex. */
export class FakeState {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  private gate: Promise<unknown> = Promise.resolve();
  readonly storage = {
    get: async <T>(k: string) => this.data.get(k) as T | undefined,
    put: async (k: string, v: unknown) => void this.data.set(k, structuredClone(v)),
    delete: async (k: string) => this.data.delete(k),
    deleteAll: async () => this.data.clear(),
    setAlarm: async (t: number) => void (this.alarm = t),
    getAlarm: async () => this.alarm,
    deleteAlarm: async () => void (this.alarm = null),
  };
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.gate.then(fn);
    this.gate = run.catch(() => {});
    return run;
  }
}

export class FakeNamespace {
  readonly objects = new Map<string, Delivery>();
  readonly states = new Map<string, FakeState>();
  env!: Env;
  /** Make calls to these object names fail (e.g. the DO is unreachable). */
  failing = new Set<string>();

  idFromName(name: string) {
    return { name } as unknown as DurableObjectId;
  }
  get(id: DurableObjectId) {
    const name = (id as unknown as { name: string }).name;
    if (this.failing.has(name)) return new Proxy({}, { get: () => async () => Promise.reject(new Error("DO unavailable")) });
    let obj = this.objects.get(name);
    if (!obj) {
      const state = new FakeState();
      this.states.set(name, state);
      obj = new Delivery(state as unknown as DurableObjectState, this.env);
      this.objects.set(name, obj);
    }
    return obj;
  }
  state(name: string): FakeState | undefined {
    return this.states.get(name);
  }
}

export function fakeEnv(): Env & { DB: FakeD1; DELIVERY: FakeNamespace } {
  const ns = new FakeNamespace();
  const env = {
    DB: new FakeD1(),
    DELIVERY: ns,
    MEDIA: {} as R2Bucket,
    ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
    ADMIN_PASSWORD: "pw",
    ENCRYPTION_KEY: "test-key",
  };
  ns.env = env as unknown as Env;
  return env as unknown as Env & { DB: FakeD1; DELIVERY: FakeNamespace };
}
