// Idempotently ensure the R2 lifecycle rule "expire anon/ objects after 7 days" on a bucket (PLAN §4 Flow 3).
// Existing rules are preserved; only the rule with our id is added/replaced. traces/ and quarantine/ are never touched.
//
//   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
//     node --experimental-strip-types scripts/setup-r2-lifecycle.ts --bucket <name> [--dry-run]
//
// Plain Node 22, no workspace imports.

const RULE_ID = "expire-anon-after-7d";
const PREFIX = "anon/";
const MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const API = "https://api.cloudflare.com/client/v4";

interface LifecycleRule {
  id: string;
  enabled: boolean;
  conditions: { prefix: string };
  deleteObjectsTransition?: { condition: { type: "Age"; maxAge: number } };
  [key: string]: unknown;
}

const desiredRule: LifecycleRule = {
  id: RULE_ID,
  enabled: true,
  conditions: { prefix: PREFIX },
  deleteObjectsTransition: { condition: { type: "Age", maxAge: MAX_AGE_SECONDS } },
};

const USAGE = `Usage: node --experimental-strip-types scripts/setup-r2-lifecycle.ts --bucket <name> [--dry-run]
Env: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (R2 edit permission)
Ensures rule "${RULE_ID}": delete objects under "${PREFIX}" after 7 days. Other rules are preserved.`;

function sameRule(a: LifecycleRule, b: LifecycleRule): boolean {
  return (
    JSON.stringify([a.enabled, a.conditions, a.deleteObjectsTransition]) ===
    JSON.stringify([b.enabled, b.conditions, b.deleteObjectsTransition])
  );
}

/** Pure merge: replace the rule with our id (or append); never drop or edit anything else. */
export function mergeRules(existing: LifecycleRule[]): { rules: LifecycleRule[]; changed: boolean } {
  const current = existing.find((r) => r.id === RULE_ID);
  if (current && sameRule(current, desiredRule)) return { rules: existing, changed: false };
  const rules = current
    ? existing.map((r) => (r.id === RULE_ID ? desiredRule : r))
    : [...existing, desiredRule];
  return { rules, changed: true };
}

async function call(token: string, url: string, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  const json = (await res.json().catch(() => null)) as {
    success?: boolean;
    result?: unknown;
    errors?: unknown;
  } | null;
  if (!res.ok || !json?.success) {
    throw new Error(
      `Cloudflare API ${init.method ?? "GET"} failed (${res.status}): ${JSON.stringify(json?.errors ?? null)}`,
    );
  }
  return json.result;
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const bucketIdx = argv.indexOf("--bucket");
  const bucket = bucketIdx >= 0 ? argv[bucketIdx + 1] : undefined;
  const dryRun = argv.includes("--dry-run");
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: standalone script, not a turbo task
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: standalone script, not a turbo task
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!bucket || bucket.startsWith("--")) {
    console.error(USAGE);
    return 2;
  }
  if (!account || !token) {
    console.error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required");
    return 2;
  }
  const url = `${API}/accounts/${encodeURIComponent(account)}/r2/buckets/${encodeURIComponent(bucket)}/lifecycle`;
  const result = (await call(token, url)) as { rules?: LifecycleRule[] } | null;
  const { rules, changed } = mergeRules(result?.rules ?? []);
  if (!changed) {
    console.log(`bucket ${bucket}: rule ${RULE_ID} already up to date (${rules.length} rule(s) total)`);
    return 0;
  }
  console.log(`bucket ${bucket}: ${dryRun ? "would set" : "setting"} ${rules.length} rule(s):`);
  console.log(JSON.stringify(rules, null, 2));
  if (dryRun) return 0;
  await call(token, url, { method: "PUT", body: JSON.stringify({ rules }) });
  console.log("done");
  return 0;
}

// Run only when executed directly (keeps `mergeRules` importable in tests).
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
