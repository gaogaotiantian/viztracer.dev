import type { CreateApiTokenInput } from "@vt/contracts";
import { seedUser } from "@vt/test-fixtures";
import { describe, expect, it } from "vitest";
import { db, NOW, repos } from "./helpers";

let n = 0;
function input(userId: string, over: Partial<CreateApiTokenInput> = {}): CreateApiTokenInput {
  n += 1;
  return {
    id: `tok_${String(n).padStart(26, "0")}`,
    userId,
    name: `token ${n}`,
    tokenHash: n.toString(16).padStart(64, "a"),
    tokenHint: "hint",
    scopes: ["traces:write"],
    expiresAt: NOW + 1000,
    now: NOW,
    maxTokens: 10,
    ...over,
  };
}

describe("api_tokens repository (PLAN §14.5)", () => {
  it("stores write as read + write, finds by hash until expiry, and throttles last_used_at", async () => {
    const uid = await seedUser(db);
    const made = await repos.apiTokens.createIfUnderCap(input(uid, { tokenHash: "f".repeat(64) }));
    expect(made).toMatchObject({
      ok: true,
      token: { scopes: ["traces:read", "traces:write"], lastUsedAt: null },
    });
    if (!made.ok) throw new Error("unreachable");

    expect((await repos.apiTokens.findActiveByHash("f".repeat(64), NOW + 999))?.id).toBe(made.token.id);
    expect(await repos.apiTokens.findActiveByHash("f".repeat(64), NOW + 1000)).toBeNull(); // expires_at is exclusive
    expect(await repos.apiTokens.findActiveByHash("e".repeat(64), NOW)).toBeNull();

    const lastUsed = async () => (await repos.apiTokens.listByUser(uid))[0]?.lastUsedAt;
    await repos.apiTokens.touchLastUsed(made.token.id, NOW + 5, 100);
    expect(await lastUsed()).toBe(NOW + 5);
    await repos.apiTokens.touchLastUsed(made.token.id, NOW + 50, 100);
    expect(await lastUsed()).toBe(NOW + 5);
    await repos.apiTokens.touchLastUsed(made.token.id, NOW + 105, 100);
    expect(await lastUsed()).toBe(NOW + 105);
  });

  it("concurrent creation never exceeds the cap", async () => {
    const uid = await seedUser(db);
    const results = await Promise.all(
      Array.from({ length: 13 }, () => repos.apiTokens.createIfUnderCap(input(uid))),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    expect(results.find((r) => !r.ok)).toEqual({ ok: false, code: "QUOTA_EXCEEDED", used: 10, max: 10 });
    expect(await repos.apiTokens.listByUser(uid)).toHaveLength(10);
  });

  it("refuses suspended and deleting owners inside the insert", async () => {
    const suspended = await seedUser(db, { status: "suspended" });
    const deleting = await seedUser(db, { status: "deleting" });
    expect(await repos.apiTokens.createIfUnderCap(input(suspended))).toEqual({
      ok: false,
      code: "ACCOUNT_SUSPENDED",
    });
    expect(await repos.apiTokens.createIfUnderCap(input(deleting))).toEqual({
      ok: false,
      code: "ACCOUNT_DELETING",
    });
    expect(await repos.apiTokens.listByUser(suspended)).toEqual([]);
  });

  it("deletes only the owner's token, and account deletion removes every token at once", async () => {
    const owner = await seedUser(db);
    const other = await seedUser(db);
    const made = await repos.apiTokens.createIfUnderCap(input(owner));
    if (!made.ok) throw new Error("unreachable");
    expect(await repos.apiTokens.deleteOwned(other, made.token.id)).toBe(false);
    expect(await repos.apiTokens.listByUser(owner)).toHaveLength(1);

    await repos.users.beginAccountDeletion(owner, NOW);
    expect(await repos.apiTokens.listByUser(owner)).toEqual([]);
    expect(await repos.apiTokens.createIfUnderCap(input(owner))).toMatchObject({ ok: false });
  });
});
