import { useEffect, useRef, useState } from "react";
import { TURNSTILE_SITE_KEY } from "../config";
import { loadTurnstile, type TurnstileAppearance } from "../lib/turnstile";
import { ErrorText } from "./ui";

export interface TurnstileWidgetProps {
  onToken(token: string | null): void;
  onError?(message: string): void;
  appearance?: TurnstileAppearance;
}

/** Explicit rendering; tokens are invalidated on expiry or a verification error. */
export function TurnstileWidget({ onToken, onError, appearance = "always" }: TurnstileWidgetProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const callbacks = useRef({ onToken, onError });
  callbacks.current = { onToken, onError };
  useEffect(() => {
    let widgetId: string | null = null;
    let cancelled = false;
    function fail(message: string) {
      if (cancelled) return;
      callbacks.current.onToken(null);
      callbacks.current.onError?.(message);
      setError(message);
    }
    loadTurnstile()
      .then((ts) => {
        if (cancelled || !ref.current) return;
        widgetId = ts.render(ref.current, {
          sitekey: TURNSTILE_SITE_KEY,
          appearance,
          callback: (token) => {
            if (!cancelled) callbacks.current.onToken(token);
          },
          "expired-callback": () => {
            if (!cancelled) callbacks.current.onToken(null);
          },
          "error-callback": () => fail("Bot verification failed. Please try again."),
        });
      })
      .catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
      if (widgetId && window.turnstile) window.turnstile.remove(widgetId);
    };
  }, [appearance]);
  return (
    <div>
      <div ref={ref} data-testid="turnstile" />
      {!onError && <ErrorText>{error}</ErrorText>}
    </div>
  );
}
