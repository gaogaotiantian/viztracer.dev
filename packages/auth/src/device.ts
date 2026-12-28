import { DeviceRedeemBodySchema } from "@vt/contracts";
import { APIError, createAuthEndpoint } from "better-auth/api";
import {
  type DeviceAuthorizationGrant,
  deviceAuthorization,
  redeemDeviceCode,
} from "better-auth/plugins/device-authorization";
import type { Auth } from "./auth";

/**
 * CLI browser login (PLAN §14.6): the OAuth device flow, run by Better Auth's `deviceAuthorization` plugin.
 *
 * The plugin owns the protocol (code generation, polling, expiry, one-time redemption). This module narrows it to what
 * viztracer.dev exposes: one fixed client, no plugin HTTP endpoints, and redemption that yields a user id for minting a
 * Personal Access Token and never a browser-grade session.
 */
export const DEVICE_CLIENT_ID = "viztracer-cli";
export const DEVICE_CODE_TTL_SECONDS = 600;
export const DEVICE_POLL_INTERVAL_SECONDS = 5;
/** Where the user types the code (an SPA route on the app origin). */
export const DEVICE_VERIFICATION_PATH = "/device";

/** The plugin's HTTP endpoints. All are disabled: the API exposes its own `/api/v1/device/*` routes instead. */
export const DEVICE_DISABLED_PATHS = [
  "/device/code",
  "/device/token",
  "/device",
  "/device/approve",
  "/device/deny",
] as const;

const invalidGrant = () =>
  new APIError("BAD_REQUEST", { error: "invalid_grant", error_description: "Invalid device code" });

/**
 * Marks every device code as redeemable only through {@link redeemDeviceLogin}: even if the plugin's own token
 * endpoint were re-enabled, it would refuse to turn a code into a session.
 */
const tokenOnlyGrant = {
  requestSchemaFields: {},
  deviceCodeSchemaFields: {},
  authorizeRequest: () => undefined,
  assertSessionRedemption: () => {
    throw invalidGrant();
  },
  getVerificationContext: () => undefined,
} satisfies DeviceAuthorizationGrant;

/** Server-only endpoint (no HTTP path): runs the plugin's polling and one-time claim state machine, session-free. */
const redeemEndpoint = createAuthEndpoint.serverOnly(
  { method: "POST", body: DeviceRedeemBodySchema },
  async (ctx) => {
    const { claimedDeviceCode } = await redeemDeviceCode({
      ctx,
      deviceCode: ctx.body.deviceCode,
      authorizeRedemption: (record) => {
        if (record.clientId !== DEVICE_CLIENT_ID) throw invalidGrant();
        return { ownershipWhere: { field: "clientId", value: DEVICE_CLIENT_ID }, context: undefined };
      },
      prepareRedemption: () => undefined,
    });
    return { userId: claimedDeviceCode.userId, scope: claimedDeviceCode.scope ?? "" };
  },
);

export function devicePlugins() {
  return [
    deviceAuthorization({
      expiresIn: `${DEVICE_CODE_TTL_SECONDS}s`,
      interval: `${DEVICE_POLL_INTERVAL_SECONDS}s`,
      userCodeLength: 8,
      verificationUri: DEVICE_VERIFICATION_PATH,
      validateClient: (clientId) => clientId === DEVICE_CLIENT_ID,
      grant: tokenOnlyGrant,
    }),
    { id: "vt-device-login", endpoints: { redeemDeviceLogin: redeemEndpoint } },
  ];
}

/** RFC 8628 §3.5 polling answers, plus `invalid_grant` for an unknown or already-used code. */
export const DEVICE_POLL_ERRORS = [
  "authorization_pending",
  "slow_down",
  "expired_token",
  "access_denied",
  "invalid_grant",
] as const;
export type DevicePollError = (typeof DEVICE_POLL_ERRORS)[number];

function protocolError(err: unknown): string | null {
  if (!(err instanceof APIError)) return null;
  const body: unknown = err.body;
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  return typeof body.error === "string" ? body.error : null;
}

export interface DeviceCodeGrant {
  deviceCode: string;
  userCode: string;
  expiresIn: number;
  interval: number;
}

/** Starts a login for the CLI. `scope` is stored with the code and shown to the user before they approve. */
export async function requestDeviceCode(auth: Auth, scope: string): Promise<DeviceCodeGrant> {
  const res = await auth.api.deviceCode({ body: { client_id: DEVICE_CLIENT_ID, scope } });
  return {
    deviceCode: res.device_code,
    userCode: res.user_code,
    expiresIn: res.expires_in,
    interval: res.interval,
  };
}

/**
 * Looks up a user code for the signed-in user (`headers` carry the session cookie). The first signed-in user to look
 * up a pending code becomes its owner (plugin behaviour); only the owner gets `scope` back, so `null` covers "no such
 * code", "expired" and "someone else's" without distinguishing them.
 */
export async function claimDeviceCode(
  auth: Auth,
  headers: Headers,
  userCode: string,
): Promise<{ status: string; scope: string } | null> {
  try {
    const res = await auth.api.deviceVerify({ query: { user_code: userCode }, headers });
    if (typeof res.scope !== "string" || res.client_id !== DEVICE_CLIENT_ID) return null;
    return { status: res.status, scope: res.scope };
  } catch (err) {
    if (protocolError(err) !== null) return null;
    throw err;
  }
}

/** One poll from the CLI. A code is redeemed at most once; every other outcome is a {@link DevicePollError}. */
export async function redeemDeviceLogin(
  auth: Auth,
  deviceCode: string,
): Promise<{ ok: true; userId: string; scope: string } | { ok: false; error: DevicePollError }> {
  try {
    const res = await auth.api.redeemDeviceLogin({ body: { deviceCode } });
    return { ok: true, userId: res.userId, scope: res.scope };
  } catch (err) {
    const code = protocolError(err);
    const known = DEVICE_POLL_ERRORS.find((e) => e === code);
    if (known) return { ok: false, error: known };
    throw err;
  }
}
