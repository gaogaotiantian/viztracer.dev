// CLI browser login (PLAN §14.6): the OAuth device flow. Better Auth's plugin runs the protocol (see @vt/auth
// `device.ts`); these routes are its only public surface. Two are for the CLI (anonymous, no cookie, no token) and three
// for the signed-in browser page. A completed login yields an ordinary Personal Access Token, never a session.
import { claimDeviceCode, createAuth, redeemDeviceLogin, requestDeviceCode } from "@vt/auth";
import {
  API_TOKEN_DEFAULT_EXPIRY_DAYS,
  ApiError,
  type ApiTokenScope,
  ApiTokenScopeSchema,
  DeviceCodeRequestSchema,
  type DeviceCodeResponse,
  DeviceTokenRequestSchema,
  type DeviceTokenResponse,
  DeviceUserCodeRequestSchema,
  type DeviceVerifyResponse,
  DeviceVerifyResponseSchema,
  MAX_API_TOKENS_PER_USER,
} from "@vt/contracts";
import { Hono } from "hono";
import { requireDisplayedAccount } from "../middleware/auth";
import { limit } from "../middleware/rateLimit";
import { type CoreContext, type CoreEnv, parseJsonBody } from "./core-util";
import { mintApiToken, requireSessionUser } from "./tokens";

const CODE_NOT_FOUND = "That code was not found or has expired";

function authFor(c: CoreContext) {
  const { users, now } = c.var.services;
  return createAuth(c.env, { users, now });
}

/** The two CLI routes are anonymous: they never act for a signed-in browser or an access token. */
function requireAnonymous(c: CoreContext): void {
  if (c.var.auth.user || c.var.auth.token) {
    throw new ApiError("FORBIDDEN", "This request must not carry a session or an access token");
  }
}

function scopeOf(stored: string | null): ApiTokenScope {
  const scope = ApiTokenScopeSchema.safeParse(stored);
  if (!scope.success) throw new ApiError("NOT_FOUND", CODE_NOT_FOUND);
  return scope.data;
}

export function createDeviceRoutes(): Hono<CoreEnv> {
  const app = new Hono<CoreEnv>();
  const decide = limit("device:decide");

  app.use("/api/v1/device/*", async (c, next) => {
    await next();
    c.res.headers.set("Cache-Control", "private, no-store");
  });

  app.post("/api/v1/device/code", limit("device:code"), async (c) => {
    requireAnonymous(c);
    const input = await parseJsonBody(c, DeviceCodeRequestSchema);
    const grant = await requestDeviceCode(authFor(c), input.scope);
    const body: DeviceCodeResponse = { ...grant, verificationUri: `${c.env.APP_ORIGIN}/device` };
    return c.json(body);
  });

  app.post("/api/v1/device/token", limit("device:poll"), async (c) => {
    requireAnonymous(c);
    const input = await parseJsonBody(c, DeviceTokenRequestSchema);
    const redeemed = await redeemDeviceLogin(authFor(c), input.deviceCode);
    let body: DeviceTokenResponse;
    if (!redeemed.ok) {
      body = { status: redeemed.error };
    } else {
      const scope = ApiTokenScopeSchema.safeParse(redeemed.scope);
      if (!scope.success) throw new ApiError("INTERNAL_ERROR", "Internal error");
      // The code is consumed at this point. If minting fails (token cap reached since approval, account no longer
      // active) the error says why, and the CLI starts a new login once that is fixed.
      const minted = await mintApiToken(c, {
        userId: redeemed.userId,
        name: input.name,
        scopes: [scope.data],
        expiresInDays: API_TOKEN_DEFAULT_EXPIRY_DAYS,
      });
      body = { status: "complete", ...minted };
    }
    return c.json(body);
  });

  // The first signed-in user to look a pending code up becomes its owner (plugin behaviour); anyone else gets 404.
  app.post("/api/v1/device/verify", limit("device:verify"), async (c) => {
    const user = requireSessionUser(c, { allowSuspended: true });
    const input = await parseJsonBody(c, DeviceUserCodeRequestSchema);
    requireDisplayedAccount(user, input.userId);
    const claim = await claimDeviceCode(authFor(c), c.req.raw.headers, input.userCode);
    const status = DeviceVerifyResponseSchema.shape.status.safeParse(claim?.status);
    if (!claim || !status.success) throw new ApiError("NOT_FOUND", CODE_NOT_FOUND);
    const body: DeviceVerifyResponse = { status: status.data, scope: scopeOf(claim.scope) };
    return c.json(body);
  });

  app.post("/api/v1/device/approve", decide, async (c) => {
    const user = requireSessionUser(c);
    const input = await parseJsonBody(c, DeviceUserCodeRequestSchema);
    requireDisplayedAccount(user, input.userId);
    const { apiTokens, deviceCodes, now } = c.var.services;
    // Checked again, atomically, when the token is minted; failing here lets the user fix it before approving.
    const used = (await apiTokens.listByUser(user.id)).length;
    if (used >= MAX_API_TOKENS_PER_USER) {
      throw new ApiError(
        "QUOTA_EXCEEDED",
        `Access token limit reached (${used} / ${MAX_API_TOKENS_PER_USER} tokens)`,
        {
          limit: "tokens",
          used,
          max: MAX_API_TOKENS_PER_USER,
        },
      );
    }
    const decided = await deviceCodes.decide({
      userCode: input.userCode,
      userId: user.id,
      decision: "approved",
      now: now(),
    });
    if (!decided) throw new ApiError("NOT_FOUND", CODE_NOT_FOUND);
    const body: DeviceVerifyResponse = { status: "approved", scope: scopeOf(decided.scope) };
    return c.json(body);
  });

  app.post("/api/v1/device/deny", decide, async (c) => {
    const user = requireSessionUser(c, { allowSuspended: true });
    const input = await parseJsonBody(c, DeviceUserCodeRequestSchema);
    requireDisplayedAccount(user, input.userId);
    const { deviceCodes, now } = c.var.services;
    const decided = await deviceCodes.decide({
      userCode: input.userCode,
      userId: user.id,
      decision: "denied",
      now: now(),
    });
    if (!decided) throw new ApiError("NOT_FOUND", CODE_NOT_FOUND);
    const body: DeviceVerifyResponse = { status: "denied", scope: scopeOf(decided.scope) };
    return c.json(body);
  });

  return app;
}
