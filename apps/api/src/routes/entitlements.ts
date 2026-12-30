import {
  ApiError,
  type RefreshEntitlementsResponse,
  ROUTE_PATTERNS,
  SPONSORS_REFRESH_MIN_INTERVAL_MS,
  SPONSORS_WEBHOOK_MAX_BYTES,
} from "@vt/contracts";
import { Hono } from "hono";
import { z } from "zod";
import { runSponsorsSync, type SponsorshipRecheck, sponsorsConfigured } from "../jobs/sponsors-sync";
import { limit } from "../middleware/rateLimit";
import { type CoreContext, type CoreEnv, requireUser } from "./core-util";

/** Pending changes have not taken effect yet (GitHub sends another event when they do), and `edited` is visibility. */
const SYNC_ACTIONS: ReadonlySet<string> = new Set(["created", "tier_changed", "cancelled"]);

// GitHub's docs do not describe the nested fields, so the sponsorship may be unreadable: the event then still triggers
// a sync, and only the prompt end is lost.
const SponsorshipEventSchema = z.object({
  action: z.string(),
  sponsorship: z
    .object({ node_id: z.string().min(1) })
    .optional()
    .catch(undefined),
});

/** The sponsorship this event may have ended, if any. */
function toRecheck(event: z.infer<typeof SponsorshipEventSchema>): SponsorshipRecheck | undefined {
  if (!event.sponsorship || event.action === "created") return undefined;
  return { sponsorshipId: event.sponsorship.node_id, absenceIsProof: event.action === "cancelled" };
}

async function readBounded(c: CoreContext, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop by throwing cancels the stream.
  for await (const chunk of c.req.raw.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new ApiError("FILE_TOO_LARGE", "Webhook body is too large");
    chunks.push(chunk);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** `X-Hub-Signature-256: sha256=<hex HMAC-SHA-256 of the raw body>`, compared in constant time. */
async function signatureMatches(
  secret: string,
  header: string | undefined,
  body: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const hex = /^sha256=([0-9a-f]{64})$/.exec(header ?? "")?.[1];
  if (!hex) return false;
  const mac = Uint8Array.from({ length: 32 }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, mac, body);
}

export function createEntitlementRoutes(): Hono<CoreEnv> {
  const app = new Hono<CoreEnv>();

  /**
   * GitHub Sponsors webhook (PLAN §14.7): the normal way a sponsorship change reaches us. The event is only a trigger;
   * who is Pro comes from the sync that re-reads GitHub, so duplicate, replayed or reordered deliveries are harmless.
   */
  app.post(ROUTE_PATTERNS.githubSponsorsWebhook, limit("webhook:sponsors"), async (c) => {
    const secret = c.env.GITHUB_SPONSORS_WEBHOOK_SECRET;
    if (!secret) throw new ApiError("NOT_FOUND", "Not found");
    const raw = await readBounded(c, SPONSORS_WEBHOOK_MAX_BYTES);
    if (!(await signatureMatches(secret, c.req.header("X-Hub-Signature-256"), raw))) {
      throw new ApiError("UNAUTHORIZED", "Invalid webhook signature");
    }
    if (c.req.header("X-GitHub-Event") !== "sponsorship") return c.json({ status: "ignored" });
    let json: unknown = null;
    try {
      json = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      // Falls through to the schema error below.
    }
    const event = SponsorshipEventSchema.safeParse(json);
    if (!event.success) throw new ApiError("VALIDATION_ERROR", "Unexpected webhook payload");
    if (!SYNC_ACTIONS.has(event.data.action)) return c.json({ status: "ignored" });

    const { entitlements, obs, now } = c.var.services;
    const recheck = toRecheck(event.data);
    const sync = runSponsorsSync(c.env, { entitlements, obs, now }, recheck ? { recheck } : {});
    // GitHub hangs up after 10 seconds; let a slow sync finish anyway.
    c.executionCtx.waitUntil(sync);
    const result = await sync;
    // Never log the payload: it describes the sponsor.
    obs.log("info", "sponsors_webhook", { action: event.data.action, sync: result.status });
    // GitHub does not retry, but it lists the delivery as failed, where the maintainer can redeliver it. A list with
    // unreadable entries counts as failed too: the sponsorship behind this event may be one of them.
    if (result.status !== "ok" || result.unreadable > 0)
      throw new ApiError("INTERNAL_ERROR", "GitHub Sponsors could not be fully checked");
    return c.json({ status: "synced" });
  });

  /**
   * "I've sponsored — check now" (PLAN §14.7). Runs the same sync, for everyone, at most once a minute. Browser session
   * only: Personal Access Tokens cannot reach it (it is not in `TOKEN_ROUTE_POLICY`).
   */
  app.post("/api/v1/me/entitlements/refresh", limit("entitlements:refresh"), async (c) => {
    const user = requireUser(c);
    const { entitlements, obs, now } = c.var.services;
    let status: RefreshEntitlementsResponse["status"] = "unavailable";
    if (sponsorsConfigured(c.env)) {
      if (!user.githubLinked) {
        throw new ApiError("FORBIDDEN", "Connect a GitHub account first", { reason: "github_not_linked" });
      }
      // Fails closed: if the throttle cannot be checked, no sync runs.
      const acquired = await entitlements
        .tryAcquireSync(now(), SPONSORS_REFRESH_MIN_INTERVAL_MS)
        .catch(() => false);
      status = "throttled";
      if (acquired) {
        const result = await runSponsorsSync(c.env, { entitlements, obs, now });
        if (result.status === "failed") {
          throw new ApiError("INTERNAL_ERROR", "GitHub Sponsors could not be checked; try again later");
        }
        status = "checked";
      }
    }
    const body: RefreshEntitlementsResponse = {
      status,
      tier: (await entitlements.getTier(user.id)) ?? user.tier,
    };
    c.header("Cache-Control", "private, no-store");
    return c.json(body);
  });

  return app;
}
