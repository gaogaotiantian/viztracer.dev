/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly STAGING: boolean;
  readonly VITE_VIEWER_ORIGIN?: string;
  readonly VITE_TURNSTILE_SITE_KEY: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
