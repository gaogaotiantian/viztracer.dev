// Lazy Cloudflare Turnstile loader (explicit rendering). The script is only injected when a widget is shown, so pages
// without anonymous uploads / abuse reports make zero third-party requests.

export type TurnstileAppearance = "always" | "execute" | "interaction-only";

interface TurnstileApi {
  render(
    el: HTMLElement,
    opts: {
      sitekey: string;
      appearance?: TurnstileAppearance;
      callback(token: string): void;
      "expired-callback"?(): void;
      "error-callback"?(): void;
    },
  ): string;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let loading: Promise<TurnstileApi> | null = null;

export function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!loading) {
    loading = new Promise<TurnstileApi>((resolve, reject) => {
      const s = document.createElement("script");
      s.src = SCRIPT_SRC;
      s.async = true;
      s.onload = () =>
        window.turnstile ? resolve(window.turnstile) : reject(new Error("Turnstile unavailable"));
      s.onerror = () => {
        loading = null;
        reject(new Error("Could not load the bot-verification widget"));
      };
      document.head.appendChild(s);
    });
  }
  return loading;
}
