// Small request helpers shared by the M5 route modules (traces, share, og, admin).
import { ApiError, TICKET_TTL_SECONDS, type UserProfile } from "@vt/contracts";
import type { AppEnv, AppVariables } from "@vt/contracts/env";
import type { Context } from "hono";
import type { z } from "zod";

export type CoreEnv = { Bindings: AppEnv; Variables: AppVariables };
export type CoreContext = Context<CoreEnv>;

function validationError(error: z.ZodError, what: string): ApiError {
  return new ApiError("VALIDATION_ERROR", `${what} failed validation`, {
    issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  });
}

/** Parse a JSON body; an empty body counts as `{}` (so schemas with all-optional/default fields accept it). */
export async function parseJsonBody<S extends z.ZodType>(c: CoreContext, schema: S): Promise<z.output<S>> {
  const text = await c.req.text();
  let json: unknown = {};
  if (text.trim() !== "") {
    try {
      json = JSON.parse(text);
    } catch {
      throw new ApiError("VALIDATION_ERROR", "Request body is not valid JSON");
    }
  }
  const res = schema.safeParse(json);
  if (!res.success) throw validationError(res.error, "Request body");
  return res.data;
}

export function parseQuery<S extends z.ZodType>(c: CoreContext, schema: S): z.output<S> {
  const res = schema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams));
  if (!res.success) throw validationError(res.error, "Query");
  return res.data;
}

/** 401 anonymous, 409 deleting; 403 suspended unless `allowSuspended`. */
export function requireUser(c: CoreContext, opts: { allowSuspended?: boolean } = {}): UserProfile {
  const user = c.var.auth.user;
  if (!user) throw new ApiError("UNAUTHORIZED", "Sign in required");
  if (user.status === "deleting") throw new ApiError("ACCOUNT_DELETING", "Account is being deleted");
  if (user.status === "suspended" && !opts.allowSuspended) {
    throw new ApiError("ACCOUNT_SUSPENDED", "Account is suspended");
  }
  return user;
}

/** 401 anonymous, 403 non-admin. Returns the admin's user id. */
export function requireAdminId(c: CoreContext): string {
  const { user, isAdmin } = c.var.auth;
  if (!user) throw new ApiError("UNAUTHORIZED", "Sign in required");
  if (!isAdmin) throw new ApiError("FORBIDDEN", "Admin only");
  return user.id;
}

/** Hide malformed ids / tokens behind the same 404 as missing resources. */
export function parseOr404<T>(schema: z.ZodType<T>, value: string): T {
  const res = schema.safeParse(value);
  if (!res.success) throw new ApiError("NOT_FOUND", "Not found");
  return res.data;
}

/** Download-filename stem for `TicketPayload.fn` (`^[A-Za-z0-9._-]{1,80}$`; the viewer appends `.json.gz`). */
export function sanitizeFilename(title: string): string {
  const stem = title
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._]+|_+$/g, "")
    .slice(0, 64);
  return stem === "" ? "trace" : stem;
}

/** Mint a view + download ticket pair for a trace (5-minute TTL). */
export async function mintTickets(
  c: CoreContext,
  rec: { id: string; r2Key: string; title: string },
): Promise<{ viewTicket: string; downloadTicket: string; exp: number }> {
  const { tickets, now } = c.var.services;
  const exp = Math.floor(now() / 1000) + TICKET_TTL_SECONDS;
  const base = { tid: rec.id, key: rec.r2Key, exp };
  const fn = sanitizeFilename(rec.title);
  const [viewTicket, downloadTicket] = await Promise.all([
    tickets.sign({ ...base, act: "view" }),
    tickets.sign({ ...base, act: "download", fn }),
  ]);
  return { viewTicket, downloadTicket, exp };
}
