/** Viewer origin (cookie-less Perfetto host). Injected at build time from VITE_VIEWER_ORIGIN. */
export const VIEWER_ORIGIN: string = (import.meta.env.VITE_VIEWER_ORIGIN || "http://localhost:8788").replace(
  /\/+$/,
  "",
);

/** Cloudflare Turnstile site key, supplied by the Vite build configuration. */
export const TURNSTILE_SITE_KEY: string = import.meta.env.VITE_TURNSTILE_SITE_KEY;

export const VIZTRACER_URL = "https://github.com/gaogaotiantian/viztracer";
export const REPO_URL = "https://github.com/gaogaotiantian/viztracer.dev";
export const ISSUES_URL = `${REPO_URL}/issues`;

export const ABUSE_EMAIL = "abuse@viztracer.dev";
