import {
  type GetTraceResponse,
  type ListTracesResponse,
  type PatchTraceResponse,
  TicketResponseSchema,
} from "@vt/contracts";
import { SEED_CREATED_AT, seedTrace, seedUser } from "@vt/test-fixtures";
import { beforeAll, describe, expect, it } from "vitest";
import { stubGuardrail, VIEWER_ORIGIN } from "../harness";
import { as, bucket, db, exists, jsonInit, makeCoreApp, put, rows, sha256, traceId } from "./support";

const t = makeCoreApp();
const P = "A";
const ALICE = "user_alice_a";
const BOB = "user_bob_a";
const err = async (res: Response): Promise<string> =>
  ((await res.json()) as { error: { code: string } }).error.code;

beforeAll(async () => {
  await seedUser(db(), { id: ALICE });
  await seedUser(db(), { id: BOB });
});

describe("trace CRUD + isolation", () => {
  it("lists and reads only the owner's traces; others get 404, anonymous 401", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 1), ownerId: ALICE, title: "alice trace" });
    await seedTrace(db(), { id: traceId(P, 2), ownerId: BOB, title: "bob trace" });

    const list = (await (await t.request("/api/v1/traces", as(ALICE))).json()) as ListTracesResponse;
    expect(list.items.map((i) => i.title)).toEqual(["alice trace"]);

    const got = await t.request(`/api/v1/traces/${id}`, as(ALICE));
    expect(got.status).toBe(200);
    expect(((await got.json()) as GetTraceResponse).viewCount).toBeNull();

    expect((await t.request(`/api/v1/traces/${id}`, as(BOB))).status).toBe(404);
    expect((await t.request(`/api/v1/traces/${id}`, jsonInit("PATCH", { title: "x" }, BOB))).status).toBe(
      404,
    );
    expect((await t.request(`/api/v1/traces/${id}`, as(BOB, { method: "DELETE" }))).status).toBe(404);
    expect((await t.request(`/api/v1/traces/${id}/ticket`, as(BOB, { method: "POST" }))).status).toBe(404);
    const anon = await t.request(`/api/v1/traces/${id}`);
    expect(anon.status).toBe(401);
    expect(await err(anon)).toBe("UNAUTHORIZED");
  });

  it("toggling visibility mints/clears the share token and rotate invalidates the old link", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 3), ownerId: ALICE, visibility: "private" });
    const patch = async (body: unknown) =>
      (await (
        await t.request(`/api/v1/traces/${id}`, jsonInit("PATCH", body, ALICE))
      ).json()) as PatchTraceResponse;

    const shared = await patch({ visibility: "unlisted_link", title: "renamed" });
    expect(shared.trace.title).toBe("renamed");
    const oldUrl = shared.trace.shareUrl ?? "";
    expect(oldUrl).toMatch(/^https:\/\/app\.test\/s\//);
    const oldToken = oldUrl.split("/s/")[1] ?? "";
    expect((await t.request(`/api/v1/share/${oldToken}`)).status).toBe(200);

    const rot = await t.request(`/api/v1/traces/${id}/share/rotate`, as(ALICE, { method: "POST" }));
    const newUrl = ((await rot.json()) as { shareUrl: string }).shareUrl;
    expect(newUrl).not.toBe(oldUrl);
    expect((await t.request(`/api/v1/share/${oldToken}`)).status).toBe(404);
    expect((await t.request(`/api/v1/share/${newUrl.split("/s/")[1]}`)).status).toBe(200);

    expect((await patch({ visibility: "private" })).trace.shareUrl).toBeNull();
    expect((await t.request(`/api/v1/share/${newUrl.split("/s/")[1]}`)).status).toBe(404);
    const rotPrivate = await t.request(`/api/v1/traces/${id}/share/rotate`, as(ALICE, { method: "POST" }));
    expect(rotPrivate.status).toBe(400);
  });

  it("extendExpiry moves expiry to now + retention", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 4), ownerId: ALICE, expiresAt: t.clock() + 1000 });
    const res = (await (
      await t.request(`/api/v1/traces/${id}`, jsonInit("PATCH", { extendExpiry: true }, ALICE))
    ).json()) as PatchTraceResponse;
    expect(res.trace.expiresAt).toBe(t.clock() + 30 * 86_400_000);
  });

  it("owner delete soft-deletes, removes the R2 object and stamps r2_purged_at", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 5), ownerId: ALICE });
    await put(`traces/${id}.json.gz`);
    const res = await t.request(`/api/v1/traces/${id}`, as(ALICE, { method: "DELETE" }));
    expect(res.status).toBe(204);
    expect(await exists(`traces/${id}.json.gz`)).toBe(false);
    const [row] = await rows<{ state: string; r2_purged_at: number | null; title: string }>(
      "SELECT state, r2_purged_at, title FROM traces WHERE id = ?",
      id,
    );
    expect(row).toMatchObject({ state: "deleted", title: "[deleted]" });
    expect(row?.r2_purged_at).not.toBeNull();
    expect((await t.request(`/api/v1/traces/${id}`, as(ALICE))).status).toBe(404);
  });

  it("anonymous delete needs the right X-Delete-Token header", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 6), anonDeleteHash: await sha256("right-token") });
    await put(`anon/${id}.json.gz`);
    const del = (token?: string) =>
      t.request(`/api/v1/traces/${id}`, {
        method: "DELETE",
        ...(token ? { headers: { "X-Delete-Token": token } } : {}),
      });
    expect((await del()).status).toBe(401);
    expect((await del("wrong-token")).status).toBe(404);
    expect(await exists(`anon/${id}.json.gz`)).toBe(true);
    expect((await del("right-token")).status).toBe(204);
    expect(await exists(`anon/${id}.json.gz`)).toBe(false);
    // the token is never accepted in the URL
    const id2 = await seedTrace(db(), { id: traceId(P, 7), anonDeleteHash: await sha256("tok2") });
    expect((await t.request(`/api/v1/traces/${id2}?token=tok2`, { method: "DELETE" })).status).toBe(401);
  });

  it("mints view + download tickets", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 8), ownerId: ALICE, title: "My trace: v2/final!" });
    const res = await t.request(`/api/v1/traces/${id}/ticket`, as(ALICE, { method: "POST" }));
    expect(res.status).toBe(200);
    const body = TicketResponseSchema.parse(await res.json());
    expect(body.viewUrl.startsWith(`${VIEWER_ORIGIN}/perfetto/#!/?url=/t/`)).toBe(true);
    expect(body.downloadUrl.startsWith(`${VIEWER_ORIGIN}/dl/`)).toBe(true);
    expect(body.expiresAt).toBe(t.clock() + 300_000);
    const nowSec = Math.floor(t.clock() / 1000);
    const viewTicket = body.viewUrl.split("/t/")[1]?.split("/")[0] ?? "";
    const view = await t.services.tickets.verify(viewTicket, "view", nowSec);
    const dl = await t.services.tickets.verify(body.downloadUrl.split("/dl/")[1] ?? "", "download", nowSec);
    expect(view).toMatchObject({ tid: id, key: `traces/${id}.json.gz`, exp: nowSec + 300 });
    expect(dl?.fn).toBe("My_trace_v2_final");
  });

  it("quarantined, deleted and expired traces are 404", async () => {
    const q = await seedTrace(db(), { id: traceId(P, 9), ownerId: ALICE, state: "quarantined" });
    const d = await seedTrace(db(), { id: traceId(P, 10), ownerId: ALICE, state: "deleted" });
    const e = await seedTrace(db(), { id: traceId(P, 11), ownerId: ALICE, expiresAt: SEED_CREATED_AT });
    for (const id of [q, d, e]) {
      expect((await t.request(`/api/v1/traces/${id}`, as(ALICE))).status).toBe(404);
      expect((await t.request(`/api/v1/traces/${id}/ticket`, as(ALICE, { method: "POST" }))).status).toBe(
        404,
      );
    }
  });

  it("rejects same-site viewer-origin CSRF with INVALID_ORIGIN", async () => {
    const id = await seedTrace(db(), { id: traceId(P, 12), ownerId: ALICE });
    const res = await t.request(
      `/api/v1/traces/${id}`,
      as(ALICE, { method: "DELETE", headers: { Origin: VIEWER_ORIGIN } }),
    );
    expect(res.status).toBe(403);
    expect(await err(res)).toBe("INVALID_ORIGIN");
  });
});

describe("guardrail tripped", () => {
  it("only blocks uploads: reads and deletes still pass", async () => {
    const g = makeCoreApp({ guardrail: stubGuardrail(true) });
    const id = await seedTrace(db(), { id: traceId(P, 13), ownerId: ALICE });
    await bucket().put(`traces/${id}.json.gz`, "x");
    expect((await g.request(`/api/v1/traces/${id}`, as(ALICE))).status).toBe(200);
    expect((await g.request(`/api/v1/traces/${id}`, as(ALICE, { method: "DELETE" }))).status).toBe(204);
  });
});
