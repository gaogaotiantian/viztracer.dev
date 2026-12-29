import type { z } from "zod";
import { ApiErrorSchema, type ErrorCode } from "./errors";
import { apiPaths, encodeUploadMeta, HEADERS, UPLOAD_CONTENT_TYPE } from "./http";
import {
  type AdminActionResponse,
  AdminActionResponseSchema,
  type AdminEntitlementsResponse,
  AdminEntitlementsResponseSchema,
  type AdminOverviewResponse,
  AdminOverviewResponseSchema,
  type AdminReportsResponse,
  AdminReportsResponseSchema,
  type CreateApiTokenRequestInput,
  type CreateApiTokenResponse,
  CreateApiTokenResponseSchema,
  type CreateReportRequestInput,
  type CreateReportResponse,
  CreateReportResponseSchema,
  type DeviceUserCodeRequestInput,
  type DeviceVerifyResponse,
  DeviceVerifyResponseSchema,
  type DismissReportRequestInput,
  type GetTraceResponse,
  GetTraceResponseSchema,
  type GrantEntitlementRequest,
  type GuardrailUpdateRequest,
  type GuardrailUpdateResponse,
  GuardrailUpdateResponseSchema,
  type ListApiTokensResponse,
  ListApiTokensResponseSchema,
  type ListReportsQueryInput,
  type ListTracesQueryInput,
  type ListTracesResponse,
  ListTracesResponseSchema,
  type MeResponse,
  MeResponseSchema,
  type PatchTraceRequest,
  type PatchTraceResponse,
  PatchTraceResponseSchema,
  type PublicShareResponse,
  PublicShareResponseSchema,
  type QuarantineRequest,
  type RefreshEntitlementsResponse,
  RefreshEntitlementsResponseSchema,
  type RevokeEntitlementRequest,
  type RotateShareResponse,
  RotateShareResponseSchema,
  type SuspendUserRequest,
  type TakedownRequestInput,
  type TicketResponse,
  TicketResponseSchema,
  type UploadHeaderMetaInput,
  type UploadResponse,
  UploadResponseSchema,
} from "./schemas";

/** Thrown for every non-2xx response (and for malformed 2xx bodies). Carries the server's `ApiErrorSchema` envelope. */
export class ApiClientError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;
  readonly requestId: string | null;

  constructor(init: {
    status: number;
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown> | undefined;
    requestId?: string | null;
  }) {
    super(init.message);
    this.name = "ApiClientError";
    this.status = init.status;
    this.code = init.code;
    this.details = init.details;
    this.requestId = init.requestId ?? null;
  }
}

export interface ApiClientOptions {
  /** App origin, e.g. `https://example.test`. Use `""` for same-origin relative URLs in the browser. */
  baseUrl: string;
  /** Defaults to `globalThis.fetch`. Tests may inject `SELF.fetch` / a stub. */
  fetch?: typeof fetch;
  /**
   * Extra `fetch` init merged into every request, e.g. `{ credentials: "include" }` for a cross-origin browser
   * client (same-origin requests already send cookies). Typed loosely because contracts compiles without DOM libs.
   */
  requestInit?: Record<string, unknown>;
}

export interface UploadInput {
  blob: Blob;
  meta: UploadHeaderMetaInput;
  /** lowercase hex SHA-256 of `blob`'s bytes */
  sha256: string;
  /** mandatory for anonymous uploads */
  turnstileToken?: string;
  signal?: AbortSignal;
}

export interface ApiClient {
  me(): Promise<MeResponse>;
  /** `userId` is the account the page shows; refused (403, `details.reason: "account_mismatch"`) if the session is another's. */
  deleteMe(userId: string): Promise<void>;
  /** Re-check the GitHub Sponsors status now (browser session only). */
  refreshEntitlements(): Promise<RefreshEntitlementsResponse>;
  /** Personal Access Tokens: browser session only (a token can never manage tokens). */
  /** `userId` is the account the page shows; the server refuses (403, `details.reason: "account_mismatch"`) if the session is another account's. */
  listTokens(userId: string): Promise<ListApiTokensResponse>;
  createToken(body: CreateApiTokenRequestInput): Promise<CreateApiTokenResponse>;
  /** CLI browser login, browser side (PLAN §14.6): look up a code, then approve or deny it. */
  verifyDeviceCode(body: DeviceUserCodeRequestInput): Promise<DeviceVerifyResponse>;
  approveDeviceCode(body: DeviceUserCodeRequestInput): Promise<DeviceVerifyResponse>;
  denyDeviceCode(body: DeviceUserCodeRequestInput): Promise<DeviceVerifyResponse>;
  deleteToken(userId: string, id: string): Promise<void>;
  upload(input: UploadInput): Promise<UploadResponse>;
  listTraces(query?: ListTracesQueryInput): Promise<ListTracesResponse>;
  getTrace(id: string): Promise<GetTraceResponse>;
  patchTrace(id: string, body: PatchTraceRequest): Promise<PatchTraceResponse>;
  rotateShare(id: string): Promise<RotateShareResponse>;
  /** Owner (cookie) or anonymous uploader (`deleteToken` → `X-Delete-Token`). */
  deleteTrace(id: string, opts?: { deleteToken?: string }): Promise<void>;
  mintTicket(id: string): Promise<TicketResponse>;
  getShare(shareToken: string): Promise<PublicShareResponse>;
  reportShare(shareToken: string, body: CreateReportRequestInput): Promise<CreateReportResponse>;
  admin: {
    overview(): Promise<AdminOverviewResponse>;
    reports(query?: ListReportsQueryInput): Promise<AdminReportsResponse>;
    quarantine(traceId: string, body: QuarantineRequest): Promise<AdminActionResponse>;
    restore(traceId: string): Promise<AdminActionResponse>;
    takedown(traceId: string, body: TakedownRequestInput): Promise<AdminActionResponse>;
    dismissReport(id: string, body?: DismissReportRequestInput): Promise<AdminActionResponse>;
    suspendUser(userId: string, body: SuspendUserRequest): Promise<AdminActionResponse>;
    updateGuardrail(body: GuardrailUpdateRequest): Promise<GuardrailUpdateResponse>;
    listEntitlements(userId: string): Promise<AdminEntitlementsResponse>;
    grantEntitlement(userId: string, body: GrantEntitlementRequest): Promise<AdminEntitlementsResponse>;
    revokeEntitlement(id: string, body: RevokeEntitlementRequest): Promise<AdminEntitlementsResponse>;
  };
}

export function createApiClient(opts: ApiClientOptions): ApiClient {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const doFetch = (input: string, init: RequestInit): Promise<Response> => (opts.fetch ?? fetch)(input, init);

  async function fail(res: Response): Promise<never> {
    let parsed: z.infer<typeof ApiErrorSchema> | null = null;
    try {
      const r = ApiErrorSchema.safeParse(await res.json());
      parsed = r.success ? r.data : null;
    } catch {
      parsed = null;
    }
    if (parsed) {
      throw new ApiClientError({
        status: res.status,
        code: parsed.error.code,
        message: parsed.error.message,
        details: parsed.error.details,
        requestId: parsed.error.requestId,
      });
    }
    throw new ApiClientError({
      status: res.status,
      code: "INTERNAL_ERROR",
      message: `Unexpected response (HTTP ${res.status})`,
      requestId: res.headers.get(HEADERS.REQUEST_ID),
    });
  }

  async function send(
    method: string,
    path: string,
    init: { body?: BodyInit; headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<Response> {
    const reqInit: RequestInit = { method, headers: init.headers ?? {} };
    if (opts.requestInit) Object.assign(reqInit, opts.requestInit);
    if (init.body !== undefined) reqInit.body = init.body;
    if (init.signal) reqInit.signal = init.signal;
    const res = await doFetch(`${base}${path}`, reqInit);
    if (!res.ok) await fail(res);
    return res;
  }

  async function json<S extends z.ZodType>(
    schema: S,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<z.infer<S>> {
    const init: { body?: BodyInit; headers?: Record<string, string> } = {};
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "Content-Type": "application/json" };
    }
    const res = await send(method, path, init);
    const parsed = schema.safeParse(await res.json());
    if (!parsed.success) {
      throw new ApiClientError({
        status: res.status,
        code: "INTERNAL_ERROR",
        message: "Response did not match the expected schema",
        details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
        requestId: res.headers.get(HEADERS.REQUEST_ID),
      });
    }
    return parsed.data;
  }

  async function empty(method: string, path: string, headers?: Record<string, string>): Promise<void> {
    const res = await send(method, path, headers ? { headers } : {});
    await res.body?.cancel();
  }

  const admin = (method: "POST", path: string, body?: unknown) =>
    json(AdminActionResponseSchema, method, path, body ?? {});

  return {
    me: () => json(MeResponseSchema, "GET", apiPaths.me()),
    deleteMe: (userId) => empty("DELETE", `${apiPaths.me()}?userId=${encodeURIComponent(userId)}`),
    refreshEntitlements: () =>
      json(RefreshEntitlementsResponseSchema, "POST", apiPaths.meEntitlementsRefresh(), {}),
    listTokens: (userId) =>
      json(ListApiTokensResponseSchema, "GET", `${apiPaths.tokens()}?userId=${encodeURIComponent(userId)}`),
    createToken: (body) => json(CreateApiTokenResponseSchema, "POST", apiPaths.tokens(), body),
    verifyDeviceCode: (body) => json(DeviceVerifyResponseSchema, "POST", apiPaths.deviceVerify(), body),
    approveDeviceCode: (body) => json(DeviceVerifyResponseSchema, "POST", apiPaths.deviceApprove(), body),
    denyDeviceCode: (body) => json(DeviceVerifyResponseSchema, "POST", apiPaths.deviceDeny(), body),
    deleteToken: (userId, id) =>
      empty("DELETE", `${apiPaths.token(id)}?userId=${encodeURIComponent(userId)}`),
    async upload(input) {
      const headers: Record<string, string> = {
        "Content-Type": UPLOAD_CONTENT_TYPE,
        [HEADERS.TRACE_META]: encodeUploadMeta(input.meta),
        [HEADERS.TRACE_SHA256]: input.sha256,
      };
      if (input.turnstileToken) headers[HEADERS.TURNSTILE_TOKEN] = input.turnstileToken;
      const init: { body: BodyInit; headers: Record<string, string>; signal?: AbortSignal } = {
        body: input.blob,
        headers,
      };
      if (input.signal) init.signal = input.signal;
      const res = await send("PUT", apiPaths.uploads(), init);
      const parsed = UploadResponseSchema.safeParse(await res.json());
      if (!parsed.success) {
        throw new ApiClientError({
          status: res.status,
          code: "INTERNAL_ERROR",
          message: "Upload response did not match the expected schema",
        });
      }
      return parsed.data;
    },
    listTraces(query = {}) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined) qs.set(k, String(v));
      const s = qs.toString();
      return json(ListTracesResponseSchema, "GET", `${apiPaths.traces()}${s ? `?${s}` : ""}`);
    },
    getTrace: (id) => json(GetTraceResponseSchema, "GET", apiPaths.trace(id)),
    patchTrace: (id, body) => json(PatchTraceResponseSchema, "PATCH", apiPaths.trace(id), body),
    rotateShare: (id) => json(RotateShareResponseSchema, "POST", apiPaths.traceShareRotate(id)),
    deleteTrace: (id, o) =>
      empty(
        "DELETE",
        apiPaths.trace(id),
        o?.deleteToken ? { [HEADERS.DELETE_TOKEN]: o.deleteToken } : undefined,
      ),
    mintTicket: (id) => json(TicketResponseSchema, "POST", apiPaths.traceTicket(id)),
    getShare: (t) => json(PublicShareResponseSchema, "GET", apiPaths.share(t)),
    reportShare: (t, body) => json(CreateReportResponseSchema, "POST", apiPaths.shareReport(t), body),
    admin: {
      overview: () => json(AdminOverviewResponseSchema, "GET", apiPaths.adminOverview()),
      reports(query = {}) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(query)) if (v !== undefined) qs.set(k, String(v));
        const s = qs.toString();
        return json(AdminReportsResponseSchema, "GET", `${apiPaths.adminReports()}${s ? `?${s}` : ""}`);
      },
      quarantine: (id, body) => admin("POST", apiPaths.adminQuarantine(id), body),
      restore: (id) => admin("POST", apiPaths.adminRestore(id)),
      takedown: (id, body) => admin("POST", apiPaths.adminTakedown(id), body),
      dismissReport: (id, body) => admin("POST", apiPaths.adminDismiss(id), body),
      suspendUser: (id, body) => admin("POST", apiPaths.adminSuspend(id), body),
      updateGuardrail: (body) => json(GuardrailUpdateResponseSchema, "POST", apiPaths.adminGuardrail(), body),
      listEntitlements: (userId) =>
        json(AdminEntitlementsResponseSchema, "GET", apiPaths.adminUserEntitlements(userId)),
      grantEntitlement: (userId, body) =>
        json(AdminEntitlementsResponseSchema, "POST", apiPaths.adminUserEntitlements(userId), body),
      revokeEntitlement: (id, body) =>
        json(AdminEntitlementsResponseSchema, "POST", apiPaths.adminEntitlementRevoke(id), body),
    },
  };
}
