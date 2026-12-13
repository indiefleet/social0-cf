import { defineConfig } from "vitest/config";

// Unit tests run in Node (fetch, WebCrypto and streams are built in). Integration
// against the real Worker lives in test/worker.test.ts via `wrangler dev`.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], environment: "node" } });
