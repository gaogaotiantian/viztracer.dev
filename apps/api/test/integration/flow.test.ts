import { env } from "cloudflare:workers";
import { PublicShareResponseSchema, SYSTEM_CONFIG_KEYS, UploadResponseSchema } from "@vt/contracts";
import { createRepos } from "@vt/db";
import { createTicketService } from "@vt/storage";
import { seedUser } from "@vt/test-fixtures";
import { beforeAll, describe, expect, it } from "vitest";
import { anonUploadInit, call, sessionCookie, stubTurnstile, TURNSTILE_TOKEN, traceBytes } from "./support";

/** The viewer Worker verifies tickets with exactly this (`TICKET_HMAC_KEYS`), so verifying here is the viewer's view. */
const viewerTickets = () => createTicketService(env.TICKET_HMAC_KEYS);

beforeAll(() => {
  stubTurnstile();
});

describe("anonymous upload -> share -> ticket round trip (real app + real ticket service)", () => {
  it("issues view/download tickets that the viewer keys verify and that point at the stored R2 object", async () => {
    const up = await call("/api/v1/uploads", await anonUploadInit(await traceBytes(), "Round trip"));
    expect(up.status).toBe(201);
    const upload = UploadResponseSchema.parse(await up.json());
    expect(upload.shareUrl).toMatch(/^https:\/\/app\.test\/s\/[A-Za-z0-9_-]{22}$/);
    const shareToken = (upload.shareUrl ?? "").split("/s/")[1] ?? "";

    const share = await call(`/api/v1/share/${shareToken}`);
    expect(share.status).toBe(200);
    const body = PublicShareResponseSchema.parse(await share.json());

    // The SPA hands Perfetto a viewer URL with a neutral filename following the ticket.
    const viewParam = new URLSearchParams(new URL(body.viewUrl).hash.split("?")[1] ?? "").get("url") ?? "";
    expect(viewParam.startsWith("/t/")).toBe(true);
    expect(viewParam.endsWith("/trace.json.gz")).toBe(true);
    const viewTicket = viewParam.split("/")[2] ?? "";
    const downloadTicket = body.downloadUrl.split("/dl/")[1] ?? "";

    const view = await viewerTickets().verify(viewTicket, "view");
    expect(view).toMatchObject({ tid: upload.trace.id, key: `anon/${upload.trace.id}.json.gz` });
    expect(await env.TRACE_BUCKET.head(view?.key ?? "")).not.toBeNull();

    const download = await viewerTickets().verify(downloadTicket, "download");
    expect(download).toMatchObject({ tid: upload.trace.id, act: "download" });
    // A view ticket must never satisfy a download check (and vice versa), even with the same keys.
    expect(await viewerTickets().verify(viewTicket, "download")).toBeNull();
    expect(await viewerTickets().verify(downloadTicket, "view")).toBeNull();

    // A and Q differ in the data bits of the final base64url character. A and B can differ only in padding.
    const tampered = `${viewTicket.slice(0, -1)}${viewTicket.endsWith("A") ? "Q" : "A"}`;
    expect(await viewerTickets().verify(tampered, "view")).toBeNull();
  });

  it("the Turnstile verifier posts the client token to siteverify", async () => {
    const { posted } = stubTurnstile();
    const up = await call("/api/v1/uploads", await anonUploadInit(await traceBytes(), "Turnstile"));
    expect(up.status).toBe(201);
    expect(posted).toContain(TURNSTILE_TOKEN);
  });
});

describe("Upload Cost Guardrail force_on through the real app", () => {
  it("uploads get 503 while share GET and anonymous DELETE still pass", async () => {
    const up = await call("/api/v1/uploads", await anonUploadInit(await traceBytes(), "Guardrail"));
    expect(up.status).toBe(201);
    const upload = UploadResponseSchema.parse(await up.json());
    const shareToken = (upload.shareUrl ?? "").split("/s/")[1] ?? "";
    const deleteToken = upload.anonDeleteToken ?? "";

    await createRepos(env.DB).moderation.setSystemConfig(
      SYSTEM_CONFIG_KEYS.guardrail,
      { mode: "force_on" },
      Date.now(),
    );

    const blocked = await call("/api/v1/uploads", await anonUploadInit(await traceBytes(), "Blocked"));
    expect(blocked.status).toBe(503);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("GUARDRAIL_ACTIVE");

    expect((await call(`/api/v1/share/${shareToken}`)).status).toBe(200);
    const deleted = await call(`/api/v1/traces/${upload.trace.id}`, {
      method: "DELETE",
      headers: { "X-Delete-Token": deleteToken },
    });
    expect(deleted.status).toBe(204);
  });
});

describe("rate-limit bindings through the real app (fake RateLimit bindings)", () => {
  const refuse = { limit: async () => ({ success: false }) };

  it("RL_UPLOAD refusal -> 429 RATE_LIMITED with Retry-After 60", async () => {
    const res = await call("/api/v1/uploads", await anonUploadInit(await traceBytes(), "Rate limited"), {
      RL_UPLOAD: refuse,
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
  });

  it("RL_API refusal -> 429 on GET /api/v1/me, and a binding that succeeds lets it through", async () => {
    const limited = await call("/api/v1/me", {}, { RL_API: refuse });
    expect(limited.status).toBe(429);
    const allowed = await call("/api/v1/me", {}, { RL_API: { limit: async () => ({ success: true }) } });
    expect(allowed.status).toBe(200);
  });

  it("a registered user's DELETE /api/v1/me is limited by RL_UPLOAD with the user key", async () => {
    const uid = await seedUser(env.DB, { id: "usr_flow_ratelimit" });
    const cookie = await sessionCookie(uid);
    const keys: string[] = [];
    const res = await call(
      "/api/v1/me",
      { method: "DELETE", headers: { Cookie: cookie } },
      {
        RL_UPLOAD: {
          limit: async ({ key }: { key: string }) => {
            keys.push(key);
            return { success: false };
          },
        },
      },
    );
    expect(res.status).toBe(429);
    expect(keys).toEqual(["me:delete:usr_flow_ratelimit"]);
  });
});
