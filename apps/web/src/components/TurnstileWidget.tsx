import { useEffect, useRef, useState } from "react";
import { TURNSTILE_SITE_KEY } from "../config";
import { loadTurnstile } from "../lib/turnstile";
import { ErrorText } from "./ui";

/** Explicitly-rendered Cloudflare Turnstile. Calls `onToken(null)` when the token expires or errors. */
export function TurnstileWidget({ onToken }: { onToken(token: string | null): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const cb = useRef(onToken);
  cb.current = onToken;
  useEffect(() => {
    let widgetId: string | null = null;
    let cancelled = false;
    loadTurnstile()
      .then((ts) => {
        if (cancelled || !ref.current) return;
        widgetId = ts.render(ref.current, {
          sitekey: TURNSTILE_SITE_KEY,
          callback: (t) => cb.current(t),
          "expired-callback": () => cb.current(null),
          "error-callback": () => cb.current(null),
        });
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
      if (widgetId && window.turnstile) window.turnstile.remove(widgetId);
    };
  }, []);
  return (
    <div>
      <div ref={ref} data-testid="turnstile" />
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
