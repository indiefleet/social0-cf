// The slice of node:sqlite (Node 22.13+) the D1 fake uses. The project's tsconfig
// loads Workers types only, so Node's own declarations aren't in scope here.
declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): {
      all(...params: unknown[]): Record<string, unknown>[];
      run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    };
  }
}
