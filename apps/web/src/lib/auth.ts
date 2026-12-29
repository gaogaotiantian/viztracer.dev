// Better Auth endpoints (mounted by the API at /api/auth/*). We call them with fetch instead of the Better Auth
// client so the SPA bundle stays small; both are same-origin JSON POSTs (Better Auth checks Origin itself).

import { ApiClientError, ApiErrorSchema } from "@vt/contracts";

export type OAuthProvider = "github" | "google" | "microsoft";

export const PROVIDERS: ReadonlyArray<{ id: OAuthProvider; label: string }> = [
  { id: "github", label: "GitHub" },
  { id: "google", label: "Google" },
  { id: "microsoft", label: "Microsoft" },
];

export async function signIn(provider: OAuthProvider, callbackURL = "/dashboard"): Promise<void> {
  const res = await fetch("/api/auth/sign-in/social", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, callbackURL, errorCallbackURL: callbackURL }),
  });
  if (res.status === 404) {
    const error: unknown = await res.json().catch(() => null);
    if (error && typeof error === "object" && "code" in error && error.code === "PROVIDER_NOT_FOUND") {
      const label = PROVIDERS.find((item) => item.id === provider)?.label ?? provider;
      throw new Error(`${label} sign-in hasn't been set up on this site yet.`);
    }
  }
  if (!res.ok) throw new Error(`Sign-in failed (HTTP ${res.status})`);
  const body: unknown = await res.json();
  const url = typeof body === "object" && body !== null && "url" in body ? body.url : null;
  if (typeof url !== "string" || !/^https:\/\//.test(url)) throw new Error("Sign-in failed: no redirect URL");
  window.location.assign(url);
}

/** `?github=` on the page Better Auth returns to after a "Connect GitHub" attempt. */
export const GITHUB_LINK_PARAM = "github";

/**
 * Add a GitHub identity to the signed-in account (needed for Pro through GitHub Sponsors). `userId` is the account the
 * page shows: the server refuses if the session now belongs to another account. Returns to `returnTo` with
 * `?github=connected` or `?github=failed`.
 */
export async function connectGithub(userId: string, returnTo: string): Promise<void> {
  const res = await fetch(`/api/auth/link-social?userId=${encodeURIComponent(userId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "github",
      callbackURL: `${returnTo}?${GITHUB_LINK_PARAM}=connected`,
      errorCallbackURL: `${returnTo}?${GITHUB_LINK_PARAM}=failed`,
    }),
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    // Our own guard answers in the API's error shape; keep it structured so the caller can tell an account change.
    const parsed = ApiErrorSchema.safeParse(body);
    if (parsed.success) {
      const { code, message, details } = parsed.data.error;
      throw new ApiClientError({ status: res.status, code, message, details });
    }
    throw new Error(`GitHub could not be connected (HTTP ${res.status})`);
  }
  const url = typeof body === "object" && body !== null && "url" in body ? body.url : null;
  if (typeof url !== "string" || !/^https:\/\//.test(url)) throw new Error("GitHub could not be connected");
  window.location.assign(url);
}

export async function signOut(): Promise<void> {
  await fetch("/api/auth/sign-out", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}
