// GitHub Sponsors → Pro entitlements (PLAN §14.7).
//
// The sync only ever CONFIRMS sponsorships. It never ends one: a `github_sponsors` entitlement ends when no run has
// confirmed it for 72 hours (`EntitlementRepo.repair`). A bad response, a wrong token or an outage therefore cannot
// remove anyone's Pro, and overlapping runs (Cron + "check now") are harmless.
import { type ConfirmedSponsorship, SPONSORS_MIN_MONTHLY_CENTS } from "@vt/contracts";
import type { AppEnv, AppServices } from "@vt/contracts/env";
import { z } from "zod";

const GRAPHQL_URL = "https://api.github.com/graphql";
const MAX_PAGES = 50; // 5,000 sponsorships
const REQUEST_TIMEOUT_MS = 10_000;

// Fixed ordering so pages are stable while we walk them.
const QUERY = `query($cursor: String) {
  viewer {
    databaseId
    sponsorshipsAsMaintainer(first: 100, after: $cursor, activeOnly: true, includePrivate: true,
                             orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        isActive
        isOneTimePayment
        tier { monthlyPriceInCents }
        sponsorEntity { __typename ... on User { databaseId } }
      }
    }
  }
}`;

const NodeSchema = z.object({
  id: z.string().min(1),
  isActive: z.boolean(),
  isOneTimePayment: z.boolean(),
  tier: z.object({ monthlyPriceInCents: z.number() }),
  // Null when GitHub does not show us the sponsor (the field depends on the token's permissions).
  sponsorEntity: z
    .union([
      z.object({ __typename: z.literal("User"), databaseId: z.number().int().positive() }),
      // Any other kind of sponsor (an organization). A `User` without an id matches neither arm: unreadable.
      z.object({ __typename: z.string().refine((t) => t !== "User") }),
    ])
    .nullable(),
});

const PageSchema = z.object({
  // GraphQL reports failures in a 200 body: any `errors` key makes the page invalid.
  errors: z.never().optional(),
  data: z.object({
    viewer: z.object({
      databaseId: z.number().int(),
      sponsorshipsAsMaintainer: z.object({
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
        nodes: z.array(z.unknown()),
      }),
    }),
  }),
});

export type SponsorsEnv = Pick<AppEnv, "GITHUB_SPONSORS_TOKEN" | "GITHUB_SPONSORS_MAINTAINER_ID">;

export type SponsorsSyncResult =
  | { status: "off" }
  | {
      status: "ok";
      /** Sponsorships that meet the rule. */
      qualifying: number;
      /** Of those, how many belong to a viztracer.dev user. */
      confirmed: number;
      /** Nodes that could not be read: never treated as qualifying, and reported as a Cron anomaly. */
      unreadable: number;
    }
  | { status: "failed"; reason: string };

export function sponsorsConfigured(env: SponsorsEnv): boolean {
  return Boolean(env.GITHUB_SPONSORS_TOKEN && env.GITHUB_SPONSORS_MAINTAINER_ID);
}

/**
 * Qualifying rule: active, monthly (not one-time), from a personal account, at least $7 a month. Organization
 * sponsorships never qualify.
 */
function qualifies(node: z.infer<typeof NodeSchema>): ConfirmedSponsorship | "unreadable" | null {
  if (!node.isActive || node.isOneTimePayment || node.tier.monthlyPriceInCents < SPONSORS_MIN_MONTHLY_CENTS) {
    return null;
  }
  const sponsor = node.sponsorEntity;
  // Meets the rule, but we cannot tell whose it is: reported, because its owner would otherwise lose Pro silently.
  if (sponsor === null) return "unreadable";
  if (!("databaseId" in sponsor)) return null;
  return { githubUserId: String(sponsor.databaseId), sponsorshipId: node.id };
}

/** Reads every page. Throws (with a message safe to log: no token, no response body) unless every page is valid. */
export async function fetchQualifyingSponsorships(
  env: SponsorsEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<{ sponsorships: ConfirmedSponsorship[]; unreadable: number }> {
  const sponsorships: ConfirmedSponsorship[] = [];
  let unreadable = 0;
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetchImpl(GRAPHQL_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_SPONSORS_TOKEN}`,
        "Content-Type": "application/json",
        "User-Agent": "viztracer.dev-sponsors-sync",
      },
      body: JSON.stringify({ query: QUERY, variables: { cursor } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`GitHub answered HTTP ${res.status}`);
    }
    const parsed = PageSchema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new Error("GitHub response had errors or an unexpected shape");
    const viewer = parsed.data.data.viewer;
    // A token of any other account would list that account's sponsors.
    if (String(viewer.databaseId) !== env.GITHUB_SPONSORS_MAINTAINER_ID) {
      throw new Error("The Sponsors token does not belong to the configured maintainer");
    }
    for (const raw of viewer.sponsorshipsAsMaintainer.nodes) {
      const node = NodeSchema.safeParse(raw);
      if (!node.success) {
        unreadable++;
        continue;
      }
      const hit = qualifies(node.data);
      if (hit === "unreadable") unreadable++;
      else if (hit) sponsorships.push(hit);
    }
    const { hasNextPage, endCursor } = viewer.sponsorshipsAsMaintainer.pageInfo;
    if (!hasNextPage) return { sponsorships, unreadable };
    if (!endCursor) throw new Error("GitHub pagination returned no cursor");
    cursor = endCursor;
  }
  throw new Error("Too many sponsorship pages");
}

export async function runSponsorsSync(
  env: SponsorsEnv,
  services: Pick<AppServices, "entitlements" | "obs" | "now">,
  opts: { fetch?: typeof fetch } = {},
): Promise<SponsorsSyncResult> {
  if (!sponsorsConfigured(env)) return { status: "off" };
  try {
    const { sponsorships, unreadable } = await fetchQualifyingSponsorships(env, opts.fetch);
    const confirmed = await services.entitlements.confirmSponsorships(sponsorships, services.now);
    services.obs.log("info", "sponsors_sync", { qualifying: sponsorships.length, confirmed, unreadable });
    return { status: "ok", qualifying: sponsorships.length, confirmed, unreadable };
  } catch (err) {
    const reason = err instanceof Error ? err.message.slice(0, 200) : "failed";
    services.obs.log("warn", "sponsors_sync_failed", { reason });
    return { status: "failed", reason };
  }
}
