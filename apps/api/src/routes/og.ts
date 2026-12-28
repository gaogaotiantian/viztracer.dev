import { ShareTokenSchema, type TraceRecord } from "@vt/contracts";
import { Hono } from "hono";
import { limit } from "../middleware/rateLimit";
import { appSecurityHeaders } from "../middleware/security";
import type { CoreEnv } from "./core-util";

/**
 * `GET /s/:shareToken` (PLAN §7.4, run_worker_first). Serves the SPA `index.html` and rewrites existing image tags
 * to an absolute app URL. For an active `unlisted_link` trace, it also rewrites these existing text tags:
 *
 *   <title>…</title>
 *   <meta name="description" content="…">
 *   <meta property="og:title" content="…">
 *   <meta property="og:description" content="…">
 *   <meta name="twitter:title" content="…">
 *   <meta name="twitter:description" content="…">
 *
 * (Twitter tags are matched by `name=` per the Twitter spec; `property="twitter:*"` is matched too.) Missing tags are
 * simply not rewritten. Values are bounded plain text set through `setAttribute` / `setInnerContent(html:false)`, so
 * HTMLRewriter escapes them. Unknown/revoked/expired tokens get the generic index.html (SPA renders not-found).
 */
export const OG_SELECTORS = {
  title: "title",
  description: 'meta[name="description"]',
  ogTitle: 'meta[property="og:title"]',
  ogDescription: 'meta[property="og:description"]',
  ogImage: 'meta[property="og:image"]',
  twitterImage: 'meta[name="twitter:image"], meta[property="twitter:image"]',
  twitterTitle: 'meta[name="twitter:title"], meta[property="twitter:title"]',
  twitterDescription: 'meta[name="twitter:description"], meta[property="twitter:description"]',
} as const;

const MAX_TITLE = 120;
const MAX_DESCRIPTION = 200;

/** Drop control chars and angle brackets, collapse whitespace, bound length: the preview text stays inert. */
function cleanText(s: string, max: number): string {
  let out = "";
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f || ch === "<" || ch === ">" ? " " : ch;
  }
  const t = out.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

export function ogDescription(summary: TraceRecord["summary"]): string {
  const parts: string[] = [];
  if (summary.durationMs !== undefined) parts.push(formatDuration(summary.durationMs));
  if (summary.eventCount !== undefined) parts.push(`${summary.eventCount.toLocaleString("en-US")} events`);
  if (summary.viztracerVersion) parts.push(`VizTracer ${summary.viztracerVersion}`);
  return cleanText(
    parts.length > 0 ? `${parts.join(" · ")} — shared VizTracer trace` : "Shared VizTracer trace",
    MAX_DESCRIPTION,
  );
}

async function fetchIndexHtml(assets: Fetcher, url: string): Promise<Response> {
  let target = new URL("/index.html", url);
  for (let i = 0; i < 3; i++) {
    const res = await assets.fetch(new Request(target));
    const loc = res.headers.get("Location");
    if (res.status >= 300 && res.status < 400 && loc) {
      target = new URL(loc, target);
      continue;
    }
    return res;
  }
  return new Response("Not found", { status: 404 });
}

export function createOgRoutes(): Hono<CoreEnv> {
  const app = new Hono<CoreEnv>();

  app.get("/s/:shareToken", limit("og"), async (c) => {
    const { traces, now } = c.var.services;
    const token = ShareTokenSchema.safeParse(c.req.param("shareToken"));
    const rec = token.success ? await traces.findPublicByShareToken(token.data, now()) : null;
    const asset = await fetchIndexHtml(c.env.ASSETS, c.req.url);

    let res = new Response(asset.body, { status: asset.ok ? 200 : asset.status });
    if (asset.ok) {
      const setContent = (value: string) => ({
        element(el: Element) {
          el.setAttribute("content", value);
        },
      });
      const image = new URL("/og-card.png", c.env.APP_ORIGIN).href;
      const rewriter = new HTMLRewriter()
        .on(OG_SELECTORS.ogImage, setContent(image))
        .on(OG_SELECTORS.twitterImage, setContent(image));
      if (rec) {
        const title = cleanText(rec.title, MAX_TITLE) || "VizTracer trace";
        const desc = ogDescription(rec.summary);
        rewriter
          .on(OG_SELECTORS.title, {
            element(el) {
              el.setInnerContent(`${title} - VizTracer`, { html: false });
            },
          })
          .on(OG_SELECTORS.description, setContent(desc))
          .on(OG_SELECTORS.ogTitle, setContent(title))
          .on(OG_SELECTORS.ogDescription, setContent(desc))
          .on(OG_SELECTORS.twitterTitle, setContent(title))
          .on(OG_SELECTORS.twitterDescription, setContent(desc));
      }
      res = rewriter.transform(res);
    }

    const headers = new Headers(res.headers);
    headers.set("Content-Type", "text/html; charset=utf-8");
    headers.set("X-Robots-Tag", "noindex, nofollow");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Cache-Control", "private, no-store, no-transform");
    for (const [k, v] of Object.entries(appSecurityHeaders(c.env.VIEWER_ORIGIN))) headers.set(k, v);
    return new Response(res.body, { status: res.status, headers });
  });

  // The path always starts with `/s/` plus a non-empty segment, so this relative redirect cannot leave the origin.
  app.get("/s/:shareToken/", (c) => {
    const { pathname, search } = new URL(c.req.url);
    c.header("Cache-Control", "private, no-store");
    c.header("X-Robots-Tag", "noindex, nofollow");
    return c.redirect(pathname.slice(0, -1) + search);
  });

  return app;
}
