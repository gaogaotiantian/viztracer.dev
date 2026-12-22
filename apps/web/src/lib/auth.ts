// Better Auth endpoints (mounted by the API at /api/auth/*). We call them with fetch instead of the Better Auth
// client so the SPA bundle stays small; both are same-origin JSON POSTs (Better Auth checks Origin itself).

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
    body: JSON.stringify({ provider, callbackURL }),
  });
  if (!res.ok) throw new Error(`Sign-in failed (HTTP ${res.status})`);
  const body: unknown = await res.json();
  const url = typeof body === "object" && body !== null && "url" in body ? body.url : null;
  if (typeof url !== "string" || !/^https:\/\//.test(url)) throw new Error("Sign-in failed: no redirect URL");
  window.location.assign(url);
}

export async function signOut(): Promise<void> {
  await fetch("/api/auth/sign-out", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}
