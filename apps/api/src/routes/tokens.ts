// Personal Access Token management (PLAN §14.5): browser session only. A token can never list, create or revoke
// tokens: `tokenAccessGuard` already denies it, and `requireSessionUser` repeats the check here.
import { generateApiToken } from "@vt/auth";
import {
  ApiError,
  ApiTokenIdSchema,
  CreateApiTokenRequestSchema,
  type CreateApiTokenResponse,
  DAY_MS,
  type ListApiTokensResponse,
  MAX_API_TOKENS_PER_USER,
  newId,
  normalizeApiTokenScopes,
  toApiTokenView,
  type UserProfile,
} from "@vt/contracts";
import { Hono } from "hono";
import { limit } from "../middleware/rateLimit";
import { type CoreContext, type CoreEnv, parseJsonBody, parseOr404, requireUser } from "./core-util";

function requireSessionUser(c: CoreContext, opts: { allowSuspended?: boolean } = {}): UserProfile {
  if (c.var.auth.token) throw new ApiError("FORBIDDEN", "Access tokens cannot manage access tokens");
  return requireUser(c, opts);
}

/**
 * Every token-management request names the account the page is showing. If the session now belongs to another account
 * (signed in as someone else in another tab), nothing is listed, created or deleted for that other account.
 */
function requireDisplayedAccount(user: UserProfile, displayed: string | undefined): void {
  if (displayed !== user.id) {
    throw new ApiError("FORBIDDEN", "You are signed in as a different account", {
      reason: "account_mismatch",
    });
  }
}

export function createTokenRoutes(): Hono<CoreEnv> {
  const app = new Hono<CoreEnv>();
  const read = limit("tokens:read");
  const write = limit("tokens:write");

  app.use("/api/v1/tokens/*", async (c, next) => {
    await next();
    c.res.headers.set("Cache-Control", "private, no-store");
  });
  app.use("/api/v1/tokens", async (c, next) => {
    await next();
    c.res.headers.set("Cache-Control", "private, no-store");
  });

  // Suspended users may still see and revoke their tokens.
  app.get("/api/v1/tokens", read, async (c) => {
    const user = requireSessionUser(c, { allowSuspended: true });
    requireDisplayedAccount(user, c.req.query("userId"));
    const items = await c.var.services.apiTokens.listByUser(user.id);
    const body: ListApiTokensResponse = { items: items.map(toApiTokenView) };
    return c.json(body);
  });

  app.post("/api/v1/tokens", write, async (c) => {
    const user = requireSessionUser(c);
    const input = await parseJsonBody(c, CreateApiTokenRequestSchema);
    requireDisplayedAccount(user, input.userId);
    const { apiTokens, now } = c.var.services;
    const t = now();
    const generated = await generateApiToken();
    const res = await apiTokens.createIfUnderCap({
      id: newId("tok", t),
      userId: user.id,
      name: input.name,
      tokenHash: generated.hash,
      tokenHint: generated.hint,
      scopes: normalizeApiTokenScopes(input.scopes),
      expiresAt: t + input.expiresInDays * DAY_MS,
      now: t,
      maxTokens: MAX_API_TOKENS_PER_USER,
    });
    if (!res.ok) {
      if (res.code === "QUOTA_EXCEEDED") {
        throw new ApiError("QUOTA_EXCEEDED", `Access token limit reached (${res.used} / ${res.max} tokens)`, {
          limit: "tokens",
          used: res.used,
          max: res.max,
        });
      }
      throw new ApiError(
        res.code,
        res.code === "ACCOUNT_DELETING" ? "Account is being deleted" : "Account is suspended",
      );
    }
    const body: CreateApiTokenResponse = { token: toApiTokenView(res.token), secret: generated.secret };
    return c.json(body, 201);
  });

  app.delete("/api/v1/tokens/:id", write, async (c) => {
    const user = requireSessionUser(c, { allowSuspended: true });
    requireDisplayedAccount(user, c.req.query("userId"));
    const id = parseOr404(ApiTokenIdSchema, c.req.param("id"));
    if (!(await c.var.services.apiTokens.deleteOwned(user.id, id))) {
      throw new ApiError("NOT_FOUND", "Access token not found");
    }
    return c.body(null, 204);
  });

  return app;
}
