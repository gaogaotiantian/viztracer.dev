import type { TurnstileVerifier } from "@vt/contracts";

export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export function createTurnstileVerifier(
  secret: string,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): TurnstileVerifier {
  return {
    async verify(token, remoteIp) {
      if (token === "") return false;
      const body = new URLSearchParams({ secret, response: token });
      if (remoteIp) body.set("remoteip", remoteIp);
      try {
        const res = await fetchImpl(TURNSTILE_VERIFY_URL, { method: "POST", body });
        if (!res.ok) return false;
        const json = (await res.json()) as { success?: unknown };
        return json.success === true;
      } catch {
        return false;
      }
    },
  };
}
