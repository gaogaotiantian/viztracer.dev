# AGENTS.md — viztracer.dev (VizTracer Web Platform)

The full design blueprint is `PLAN.md`, a private document kept outside this repository (code
comments cite its sections as `PLAN §N`). Maintainers keep it in a separate private repository
cloned at `.private/` (git-ignored); if you have `.private/PLAN.md`, read it before changing
anything. This file holds the operational rules every coding agent must follow.

## Scope

v1.0 prototype = PLAN.md Phase 1 + Phase 2 (`S0` → `S1` → Wave 1 `M1, M2, M3, M5` → `S1.5` →
Wave 2 `M4, M7` → `S2`), plus Personal Access Tokens for the VizTracer CLI (PLAN §14.5) and CLI
browser login via the OAuth device flow (PLAN §14.6); the public HTTP reference for both is
`docs/cli-api.md`. v1.0 also has the Pro tier through GitHub Sponsors (PLAN §14.7): the `entitlements`
table is the source of truth, `user_profiles.tier` is a cache that only `EntitlementRepo` writes, and
tier-dependent writes (reservation, restore, expiry) decide in SQL, never from a tier read earlier in
the request. Nothing else from Appendix A (Paddle billing, multipart uploads, ACLs, E2EE) may appear
in v1.0 — no dormant fields, tables, error codes or tiers.

## Single-owner file map (PLAN.md §11)

Every file has exactly one owner. Never edit files outside your assignment. If you need an
interface change in `packages/contracts` or `packages/db`, stop and report it to the
supervisor instead of editing.

| Stage | Exclusive ownership                                                                                                                                       |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S0    | Root configs, `AGENTS.md`, `docs/**`, every `*/package.json`, `scripts/sync-perfetto.sh`, `scripts/check-hygiene.sh`, `apps/viewer/perfetto-version.json` |
| S1    | `packages/contracts/**`, `packages/db/**`, `packages/test-fixtures/**`                                                                                    |
| M1    | `packages/auth/**`, `apps/api/src/routes/{auth,tokens,device}.ts`, `apps/api/src/middleware/auth.ts`                                                      |
| M2    | `packages/storage/**`, `apps/api/src/routes/uploads.ts`, `apps/api/src/jobs/cron-reconcile.ts`, `scripts/setup-r2-lifecycle.ts`                           |
| M3    | `packages/scrubber/**`                                                                                                                                    |
| M5    | `packages/observability/**`, `apps/api/src/routes/{traces,share,og,admin}.ts`, `apps/api/src/middleware/rateLimit.ts`                                     |
| S1.5  | `apps/{api,viewer}/wrangler.jsonc`, `apps/api/src/{index.ts,middleware/security.ts,middleware/requestId.ts}`, minimal `apps/viewer/src/index.ts`          |
| M4    | `apps/viewer/src/**` (hardening), `apps/viewer/public/embed.{html,js}`                                                                                    |
| M7    | `apps/web/**` except `apps/web/package.json`                                                                                                              |
| M8    | `apps/api/src/routes/entitlements.ts`, `apps/api/src/jobs/sponsors-sync.ts`, `apps/api/test/entitlements/**`                                              |
| S2    | final `apps/api/src/index.ts`, `.github/workflows/ci.yml`, `tests/e2e/**`, `scripts/bench-stream-cpu.ts`                                                  |

Package-local `tsconfig.json`, `vitest.config.ts`, and `test/**` belong to the owner of that
package's source. API route tests live under `apps/api/test/<module>/` and are owned by the
module that owns the route (`test/uploads` → M2, `test/core` → M5, `test/auth` → M1,
`test/integration` → S2). The shared harness (`apps/api/vitest.config.ts`, `apps/api/test/{harness.ts,
wrangler.test.jsonc,apply-migrations.ts,env.d.ts}`) is owned by the supervisor: build route tests with
`makeTestApp(mount, { auth, services })` from `apps/api/test/harness.ts`; ask for harness changes.

## Dependencies

- `package.json` files are owned by S0/the supervisor. **Do not add dependencies**; if you
  need one, report it. Available runtime deps are already declared per package.
- Workspace packages are consumed as TypeScript source (`"exports": "./src/index.ts"`); there
  is no per-package build step. Wrangler and Vite bundle them.
- `pnpm-workspace.yaml` sets `minimumReleaseAge: 10080` (7 days), so freshly published
  versions are never resolved.

### Registry hygiene (CRITICAL)

The repository must resolve only against the public npm and PyPI registries. Never write a
registry URL, proxy host, or company domain into any tracked file (`.npmrc`, `package.json`,
`pnpm-lock.yaml`, scripts, docs, workflows). Local machines configure proxies in user-level
config only (`~/.npmrc`, `~/.pip/pip.conf`, `COREPACK_NPM_REGISTRY` in the shell). Run
`pnpm check:hygiene` before every commit.

## Pinned toolchain

Node ≥ 22 · pnpm 10.34 · TypeScript 5.9 · Zod 4 · Hono 4 · Drizzle ORM 0.45 · Better Auth 1.7 ·
Vitest 4.1 + `@cloudflare/vitest-pool-workers` 0.23 · Wrangler 4 · React 19 · React Router 7 ·
Vite 7 · Tailwind 4 · Biome 2 · Playwright 1.66.

Note: PLAN.md code samples use Zod 3 idioms. With Zod 4, write `z.record(z.string(), z.unknown())`
instead of `z.record(z.unknown())`, and keep the same validation semantics.

## Commands

```sh
pnpm install                    # install (frozen lockfile in CI: pnpm install --frozen-lockfile)
pnpm lint                       # biome check (pnpm format to auto-fix)
pnpm typecheck                  # tsc --noEmit in every workspace
pnpm test                       # vitest in every workspace
pnpm --filter @vt/<pkg> test    # one package
pnpm test:e2e                   # Playwright (tests/e2e): builds the SPA, starts both Workers on
                                #   http://app.localhost:8797 + http://viewer.localhost:8798 (distinct hosts so
                                #   cookie isolation is real), seeded session, Turnstile stubbed
node scripts/smoke-slice.mjs    # 13-check vertical slice on localhost:8787/8788 (upload → R2 → /t/ → Perfetto)
node --experimental-strip-types scripts/bench-stream-cpu.ts --help   # staging CPU/R2 sha256 benchmark
pnpm sync:perfetto              # re-sync apps/viewer/public/perfetto from the pinned source
pnpm check:hygiene              # forbid internal registry references in tracked files
```

`apps/viewer/public/perfetto/` is generated (git-ignored, ~56 MB). Run `pnpm sync:perfetto`
after cloning. With a local VizTracer clone, `VIZTRACER_REPO=/path/to/viztracer pnpm sync:perfetto`
avoids fetching the pinned commit from GitHub. The VizTracer repo is read-only to us.

## Code rules

- `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` are on everywhere.
  No `any`, no non-null assertions (`!`), no `@ts-ignore`.
- All request/response shapes come from `@vt/contracts`. Never redefine a DTO locally.
- Worker binding types (`AppEnv`, `ViewerEnv`) live in `@vt/contracts/env` so browser code never
  pulls in `@cloudflare/workers-types`.
- Timestamps are Unix epoch milliseconds, except ticket `exp` (seconds).
- Enumerated columns (`tier`, `status`, `state`, `visibility`, …) are plain `TEXT` with no `CHECK`, so a
  new value never needs a table rebuild. Validate them in code, and never rewrite a value the running
  build does not know (a rollback must not downgrade accounts on a newer tier).
- The server does not decompress uploads. The compressed size (`maxCompressedBytes`) is the only per-tier
  size limit: the browser checks it after compressing and the server enforces it. `maxRawBytes` is one
  ceiling for every tier, compared only with the size the gzip trailer declares, so `traces.raw_bytes` is
  client-supplied: show it, never use it for quota or billing. Show a tier's trace size with
  `approxRawBytes`.
- The per-account storage limit (`maxTotalBytes`) is only a safety cap on purpose: `STORAGE_SAFETY_CAP_BYTES`
  (100 GiB), above what any tier's trace count and file limit allow. Keep its enforcement and tests (a real quota
  may return), and never show it in the UI.
- A trace that never expires stores `NEVER_EXPIRES_AT` in `traces.expires_at`; the API sends
  `expiresAt: null`. Use `expiryFor` / `expiresAtForApi` from `@vt/contracts`, never the raw number.
- Logs must never contain share tokens, tickets, delete tokens, access tokens (`vt_pat_…`), cookies,
  OAuth secrets, the GitHub Sponsors token, or Sponsors webhook
  payloads and secret.
- A Personal Access Token reaches only the routes in `TOKEN_ROUTE_POLICY`
  (`apps/api/src/middleware/auth.ts`). A new route is closed to tokens until it is listed there; never
  list admin, account, token-management or `/api/auth/*` routes.
- Keep tests few and high-value, against public APIs. Large fixtures are generated at test time
  (deterministically) under `packages/test-fixtures/generated/` (git-ignored), never committed.
- Commit only when your stage's verification command is green, `pnpm lint` passes, and
  `pnpm check:hygiene` passes.
