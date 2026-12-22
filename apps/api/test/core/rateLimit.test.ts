import { seedUser } from "@vt/test-fixtures";
import { beforeAll, describe, expect, it } from "vitest";
import { as, db, makeCoreApp } from "./support";

const t = makeCoreApp();
const U = "user_rl_e";
beforeAll(async () => {
  await seedUser(db(), { id: U });
});

const binding = (limit: () => Promise<{ success: boolean }>): { RL_API: RateLimit } => ({
  RL_API: { limit: async () => limit() },
});

describe("rateLimit middleware", () => {
  it("returns 429 RATE_LIMITED and tracks rate_limited when the binding refuses", async () => {
    const keys: string[] = [];
    const res = await t.request("/api/v1/traces", as(U), {
      RL_API: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success: false };
        },
      },
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
    expect(keys).toEqual([`traces:read:${U}`]);
    expect(t.sink.events.some((e) => e.type === "rate_limited" && e.detail === "traces:read")).toBe(true);
  });

  it("fails open when the binding throws", async () => {
    const res = await t.request(
      "/api/v1/traces",
      as(U),
      binding(async () => {
        throw new Error("binding down");
      }),
    );
    expect(res.status).toBe(200);
  });
});
