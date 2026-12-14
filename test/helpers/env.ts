/**
 * An in-memory Env for route tests: D1 backed by node:sqlite with the real
 * schema, R2 as a Map. Durable Objects are mocked per test file with
 * vi.mock("../src/scheduler/delivery").
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { SCHEMA } from "../../src/db/schema";
import type { Env } from "../../src/env";

type Row = Record<string, unknown>;
type Result = { results: Row[]; success: true; meta: { changes: number } };

const bindable = (v: unknown) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v);

class Statement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly args: SQLInputValue[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new Statement(this.db, this.sql, args.map(bindable) as SQLInputValue[]);
  }
  exec(): Result {
    const stmt = this.db.prepare(this.sql);
    if (/^\s*(SELECT|WITH)\b/i.test(this.sql) || /\bRETURNING\b/i.test(this.sql)) {
      const results = stmt.all(...this.args).map((r) => ({ ...r }));
      return { results, success: true, meta: { changes: /^\s*(SELECT|WITH)\b/i.test(this.sql) ? 0 : results.length } };
    }
    return { results: [], success: true, meta: { changes: Number(stmt.run(...this.args).changes) } };
  }
  async first<T>() {
    return (this.exec().results[0] as T | undefined) ?? null;
  }
  async all<T>() {
    return this.exec() as unknown as { results: T[]; success: true; meta: { changes: number } };
  }
  async run() {
    return this.exec();
  }
}

export function fakeD1() {
  const db = new DatabaseSync(":memory:");
  for (const s of SCHEMA.split(";").map((x) => x.trim()).filter(Boolean)) db.exec(s);
  return {
    prepare: (sql: string) => new Statement(db, sql),
    async batch(stmts: Statement[]) {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => s.exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

export function fakeR2() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  return {
    objects,
    async put(key: string, body: ReadableStream | ArrayBuffer | string, opts?: { httpMetadata?: { contentType?: string } }) {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      objects.set(key, { bytes, contentType: opts?.httpMetadata?.contentType });
      return { key, size: bytes.byteLength };
    },
    async head(key: string) {
      const o = objects.get(key);
      return o ? { key, size: o.bytes.byteLength, httpMetadata: { contentType: o.contentType } } : null;
    },
    async get(key: string) {
      const o = objects.get(key);
      return o ? { key, size: o.bytes.byteLength, body: new Response(o.bytes).body } : null;
    },
  };
}

/** Workers-only global used by putStream; a pass-through is enough off the platform. */
export class FakeFixedLengthStream extends TransformStream {
  constructor(_length: number) {
    super();
  }
}

export function testEnv() {
  const media = fakeR2();
  const env = {
    DB: fakeD1(),
    MEDIA: media,
    DELIVERY: {},
    ASSETS: {},
    ADMIN_PASSWORD: "test-password",
    ENCRYPTION_KEY: "test-encryption-key",
  } as unknown as Env;
  return { env, media };
}
