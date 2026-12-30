import { ApiError } from "./errors";
import { type UploadHeaderMeta, type UploadHeaderMetaInput, UploadHeaderMetaSchema } from "./schemas";
import { base64UrlDecode, base64UrlEncode, utf8Encode } from "./util";

// ---------------------------------------------------------------------------------------------------------------
// Header names
// ---------------------------------------------------------------------------------------------------------------

export const HEADERS = {
  /** base64url(UTF-8 JSON of UploadHeaderMetaSchema) */
  TRACE_META: "X-Trace-Meta",
  /** lowercase hex SHA-256 of the exact uploaded (compressed) bytes */
  TRACE_SHA256: "X-Trace-Sha256",
  TURNSTILE_TOKEN: "X-Turnstile-Token",
  /** one-time anonymous delete token (never in URLs) */
  DELETE_TOKEN: "X-Delete-Token",
  REQUEST_ID: "X-Request-Id",
} as const;

export const UPLOAD_CONTENT_TYPE = "application/gzip";
/** Upper bound on the base64url `X-Trace-Meta` header value (schema maximum is ~6 KiB). */
export const MAX_TRACE_META_HEADER_CHARS = 16 * 1024;

/** Serialize + validate upload metadata into the `X-Trace-Meta` header value. Throws `ZodError` if invalid. */
export function encodeUploadMeta(meta: UploadHeaderMetaInput): string {
  const parsed = UploadHeaderMetaSchema.parse(meta);
  return base64UrlEncode(utf8Encode(JSON.stringify(parsed)));
}

/** Decode + validate the `X-Trace-Meta` header. Throws `ApiError("VALIDATION_ERROR")` on any problem. */
export function decodeUploadMeta(header: string | null | undefined): UploadHeaderMeta {
  if (!header || header.length > MAX_TRACE_META_HEADER_CHARS) {
    throw new ApiError("VALIDATION_ERROR", `${HEADERS.TRACE_META} header missing or too large`);
  }
  let json: unknown;
  try {
    json = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(base64UrlDecode(header)),
    );
  } catch {
    throw new ApiError("VALIDATION_ERROR", `${HEADERS.TRACE_META} is not base64url-encoded JSON`);
  }
  const res = UploadHeaderMetaSchema.safeParse(json);
  if (!res.success) {
    throw new ApiError("VALIDATION_ERROR", `${HEADERS.TRACE_META} failed validation`, {
      issues: res.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  return res.data;
}

// ---------------------------------------------------------------------------------------------------------------
// Route patterns (Hono syntax) and builders
// ---------------------------------------------------------------------------------------------------------------

/** Hono-style patterns for every API route in PLAN §14.2. */
export const ROUTE_PATTERNS = {
  auth: "/api/auth/*",
  me: "/api/v1/me",
  meEntitlementsRefresh: "/api/v1/me/entitlements/refresh",
  githubSponsorsWebhook: "/api/v1/webhooks/github-sponsors",
  tokens: "/api/v1/tokens",
  token: "/api/v1/tokens/:id",
  deviceCode: "/api/v1/device/code",
  deviceToken: "/api/v1/device/token",
  deviceVerify: "/api/v1/device/verify",
  deviceApprove: "/api/v1/device/approve",
  deviceDeny: "/api/v1/device/deny",
  uploads: "/api/v1/uploads",
  traces: "/api/v1/traces",
  trace: "/api/v1/traces/:id",
  traceShareRotate: "/api/v1/traces/:id/share/rotate",
  traceTicket: "/api/v1/traces/:id/ticket",
  share: "/api/v1/share/:shareToken",
  shareReport: "/api/v1/share/:shareToken/report",
  shareOg: "/s/:shareToken",
  adminOverview: "/api/v1/admin/overview",
  adminReports: "/api/v1/admin/reports",
  adminQuarantine: "/api/v1/admin/quarantine/:traceId",
  adminRestore: "/api/v1/admin/restore/:traceId",
  adminTakedown: "/api/v1/admin/takedown/:traceId",
  adminDismiss: "/api/v1/admin/reports/:id/dismiss",
  adminSuspend: "/api/v1/admin/users/:userId/suspend",
  adminGuardrail: "/api/v1/admin/guardrail",
  adminUserEntitlements: "/api/v1/admin/users/:userId/entitlements",
  adminEntitlementRevoke: "/api/v1/admin/entitlements/:id/revoke",
} as const;

const e = encodeURIComponent;

/** Concrete paths (path only, no origin) for the app origin. */
export const apiPaths = {
  me: () => "/api/v1/me",
  meEntitlementsRefresh: () => "/api/v1/me/entitlements/refresh",
  githubSponsorsWebhook: () => "/api/v1/webhooks/github-sponsors",
  tokens: () => "/api/v1/tokens",
  token: (id: string) => `/api/v1/tokens/${e(id)}`,
  deviceCode: () => "/api/v1/device/code",
  deviceToken: () => "/api/v1/device/token",
  deviceVerify: () => "/api/v1/device/verify",
  deviceApprove: () => "/api/v1/device/approve",
  deviceDeny: () => "/api/v1/device/deny",
  uploads: () => "/api/v1/uploads",
  traces: () => "/api/v1/traces",
  trace: (id: string) => `/api/v1/traces/${e(id)}`,
  traceShareRotate: (id: string) => `/api/v1/traces/${e(id)}/share/rotate`,
  traceTicket: (id: string) => `/api/v1/traces/${e(id)}/ticket`,
  share: (shareToken: string) => `/api/v1/share/${e(shareToken)}`,
  shareReport: (shareToken: string) => `/api/v1/share/${e(shareToken)}/report`,
  shareOg: (shareToken: string) => `/s/${e(shareToken)}`,
  adminOverview: () => "/api/v1/admin/overview",
  adminReports: () => "/api/v1/admin/reports",
  adminQuarantine: (traceId: string) => `/api/v1/admin/quarantine/${e(traceId)}`,
  adminRestore: (traceId: string) => `/api/v1/admin/restore/${e(traceId)}`,
  adminTakedown: (traceId: string) => `/api/v1/admin/takedown/${e(traceId)}`,
  adminDismiss: (id: string) => `/api/v1/admin/reports/${e(id)}/dismiss`,
  adminSuspend: (userId: string) => `/api/v1/admin/users/${e(userId)}/suspend`,
  adminGuardrail: () => "/api/v1/admin/guardrail",
  adminUserEntitlements: (userId: string) => `/api/v1/admin/users/${e(userId)}/entitlements`,
  adminEntitlementRevoke: (id: string) => `/api/v1/admin/entitlements/${e(id)}/revoke`,
} as const;

const VIEW_TRACE_FILENAME = "trace.json.gz";

/** Viewer-origin routes (PLAN §14.3). */
export const VIEWER_ROUTE_PATTERNS = {
  view: `/t/:ticket/${VIEW_TRACE_FILENAME}`,
  download: "/dl/:ticket",
  embed: "/embed",
  embedScript: "/embed.js",
  perfetto: "/perfetto/",
} as const;

export const viewerPaths = {
  view: (ticket: string) => `/t/${e(ticket)}/${VIEW_TRACE_FILENAME}`,
  download: (ticket: string) => `/dl/${e(ticket)}`,
  embed: () => "/embed",
  perfetto: () => "/perfetto/",
} as const;

/** SPA routes on the app origin (PLAN §16). `shareLink` is the public `unlisted_link` URL (`/s/:token`). */
export const appPaths = {
  trace: (id: string) => `/t/${e(id)}`,
  share: (shareToken: string) => `/s/${e(shareToken)}`,
} as const;

/** Iframe `src` that makes Perfetto fetch `/t/<ticket>/trace.json.gz` from the same viewer origin. */
export function buildViewUrl(viewerOrigin: string, ticket: string): string {
  return `${viewerOrigin}/perfetto/#!/?url=${viewerPaths.view(ticket)}`;
}

export function buildDownloadUrl(viewerOrigin: string, ticket: string): string {
  return `${viewerOrigin}${viewerPaths.download(ticket)}`;
}

export function buildShareUrl(appOrigin: string, shareToken: string): string {
  return `${appOrigin}${appPaths.share(shareToken)}`;
}
