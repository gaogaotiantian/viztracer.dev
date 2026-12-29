import { ApiError, type RefreshEntitlementsResponse, SPONSORS_REFRESH_MIN_INTERVAL_MS } from "@vt/contracts";
import { Hono } from "hono";
import { runSponsorsSync, sponsorsConfigured } from "../jobs/sponsors-sync";
import { limit } from "../middleware/rateLimit";
import { type CoreEnv, requireUser } from "./core-util";

/**
 * "I've sponsored — check now" (PLAN §14.7). Runs the same sync as the hourly Cron, for everyone, at most once a
 * minute. Browser session only: Personal Access Tokens cannot reach it (it is not in `TOKEN_ROUTE_POLICY`).
 */
export function createEntitlementRoutes(): Hono<CoreEnv> {
  const app = new Hono<CoreEnv>();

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
