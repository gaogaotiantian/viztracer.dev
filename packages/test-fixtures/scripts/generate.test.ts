// Pre-generates the large fixtures into packages/test-fixtures/generated/ (git-ignored).
// Run: pnpm --filter @vt/test-fixtures generate
import { it } from "vitest";
import { ensureGzipBomb, ensureLargeTraceGz, ensureLargeTraceRaw, ensureOversizeRaw } from "../src/node";

it("generates large fixtures", async () => {
  for (const make of [ensureLargeTraceGz, ensureLargeTraceRaw, ensureOversizeRaw, ensureGzipBomb]) {
    console.log(await make());
  }
}, 600_000);
