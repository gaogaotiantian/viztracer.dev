import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { buildHeadersFile, resolveOrigins } from "./headers";

/** Emits `dist/_headers` for Cloudflare Workers Static Assets from VITE_VIEWER_ORIGIN. */
function headersPlugin(viewerOrigin: string, staging: boolean): Plugin {
  return {
    name: "vt-headers",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "_headers", source: buildHeadersFile(viewerOrigin, staging) });
    },
  };
}

export default defineConfig(({ mode, command }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const { viewerOrigin, appOrigin } = resolveOrigins(env, command);
  const staging = appOrigin === "https://staging.viztracer.dev";
  const testSiteKey = "1x00000000000000000000AA";
  const siteKey = env.VITE_TURNSTILE_SITE_KEY?.trim();
  const allowTestKey = command === "serve" || env.VITE_ALLOW_TEST_TURNSTILE === "1";
  if ((!siteKey || siteKey === testSiteKey) && !allowTestKey) {
    throw new Error(
      "VITE_TURNSTILE_SITE_KEY is required for builds (use VITE_ALLOW_TEST_TURNSTILE=1 only for local testing)",
    );
  }
  const apiTarget = env.VITE_DEV_API_TARGET || "http://localhost:8787";
  return {
    plugins: [
      react(),
      tailwindcss(),
      headersPlugin(viewerOrigin, staging),
      {
        name: "vt-app-origin",
        transformIndexHtml: {
          order: "pre",
          handler: (html) => html.replace("%VITE_APP_ORIGIN%", appOrigin),
        },
      },
    ],
    define: {
      "import.meta.env.STAGING": JSON.stringify(staging),
      "import.meta.env.VITE_VIEWER_ORIGIN": JSON.stringify(viewerOrigin),
      "import.meta.env.VITE_TURNSTILE_SITE_KEY": JSON.stringify(siteKey || testSiteKey),
    },
    build: { outDir: "dist", emptyOutDir: true, sourcemap: false, target: "es2022" },
    worker: { format: "es" },
    server: {
      port: 5173,
      proxy: { "/api": { target: apiTarget, changeOrigin: false }, "/s/": { target: apiTarget } },
    },
  };
});
