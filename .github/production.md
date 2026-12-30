# Production releases

Merging to `main` deploys staging only. A production release needs a stable tag on the selected main commit, a successful staging deployment of that commit, a manual dispatch from `main`, and approval in the GitHub `production` environment. Pushing a tag alone has no effect.

## One-time configuration

- Restrict the GitHub `production` environment to the `main` branch and require owner review. Set its `TURNSTILE_SITE_KEY_PRODUCTION` variable to the public key for the production widget. The shared Cloudflare account ID comes from the repository secret `CLOUDFLARE_ACCOUNT_ID`.
- Create a separate Cloudflare API token with Editor access to the two existing Workers `vt-api-production` and `vt-viewer-production`, plus D1 Edit for migrations. Store it with `gh secret set CLOUDFLARE_PRODUCTION_API_TOKEN --env production`. Leave zone management out of the token. D1 Edit is account-wide, so protect both CI tokens even though each workflow resolves its own database by name.
- Use a private `vt-traces-production` bucket with the seven-day `anon/` lifecycle rule. Both Workers use this bucket and the `vt_events` dataset. The workflow applies committed migrations to `vt-api-production`. Never import staging data or credentials.
- Both Worker drafts need the same production-only `TICKET_HMAC_KEYS`. The API needs independent `BETTER_AUTH_SECRET` and `IP_HASH_SALT` values and the matching `TURNSTILE_SECRET_KEY`. Keep these in Cloudflare Worker secrets. Do not regenerate them for routine releases.

Register production OAuth clients for the web application at `https://viztracer.dev`.

| Provider | Callback                                         |
| -------- | ------------------------------------------------ |
| GitHub   | `https://viztracer.dev/api/auth/callback/github` |
| Google   | `https://viztracer.dev/api/auth/callback/google` |

Run each command from the repository root and enter the value when prompted.

```sh
pnpm --filter @vt/api exec wrangler secret put GITHUB_CLIENT_ID --env production
pnpm --filter @vt/api exec wrangler secret put GITHUB_CLIENT_SECRET --env production
pnpm --filter @vt/api exec wrangler secret put GITHUB_SPONSORS_TOKEN --env production
pnpm --filter @vt/api exec wrangler secret put GITHUB_SPONSORS_MAINTAINER_ID --env production
pnpm --filter @vt/api exec wrangler secret put GITHUB_SPONSORS_WEBHOOK_SECRET --env production
pnpm --filter @vt/api exec wrangler secret put GOOGLE_CLIENT_ID --env production
pnpm --filter @vt/api exec wrangler secret put GOOGLE_CLIENT_SECRET --env production
```

`GITHUB_SPONSORS_TOKEN` is a classic personal access token of the sponsored maintainer account with only the `read:user` scope (it must be able to list that account's sponsors, including private ones). `GITHUB_SPONSORS_MAINTAINER_ID` is that account's numeric GitHub user ID; the sync refuses to run when the token belongs to any other account. Without both, Pro through GitHub Sponsors is off and the hourly job reports an error if sponsors still hold Pro.

`GITHUB_SPONSORS_WEBHOOK_SECRET` is a long random string (`openssl rand -hex 32`) shared with the webhook that makes sponsorship changes take effect within seconds. Register the webhook after the domain is attached (First public launch). Without the secret the route answers 404, and changes arrive only through the daily sync or a user's "check now". GitHub does not retry failed deliveries, but a failed one can be redelivered from that page for 3 days.

Use the same command pattern for a dedicated read-only `CF_ANALYTICS_API_TOKEN`. After the owner signs in, set `ADMIN_USER_IDS` to the immutable production user ID from `/api/v1/me`. Missing admin IDs grant no access.

## Release

1. Check the successful main run, review database migrations for backward compatibility, and record both current Worker version IDs and a D1 recovery point before upgrading.
2. Create and push a stable tag on that commit, for example `v1.0.0`. In GitHub Actions choose **Production → Run workflow** on `main`, enter the tag, and review the commit before approving the deployment. The workflow deploys the viewer before the API.
3. Check both deployments and the API hourly trigger. The first deployment stays private while the custom domains are unattached. Keep `workers.dev` and preview URLs off.

## First public launch

Confirm the released VizTracer build, production OAuth consent, abuse inbox, rate limits, billing alerts and legal review before exposing the hosts. Disable script injection on the zone. Keep Bot Fight Mode off for the zone and keep managed challenges and Browser Integrity Check away from `/api/v1/*` and the viewer's `/dl/*`, because the VizTracer command line is not a browser (`docs/cli-api.md`). Before launch, create an access token on staging and run upload, list and download with a plain Python client to confirm Cloudflare lets it through. Attach `viewer.viztracer.dev` to the viewer first, then `viztracer.dev` to the API via Cloudflare Custom Domains. Redirect `www` to the apex. These are separate, manual launch actions.

Then add the Sponsors webhook: on the maintainer's GitHub Sponsors dashboard open **Webhooks**, enter `https://viztracer.dev/api/v1/webhooks/github-sponsors`, content type `application/json` and the value of `GITHUB_SPONSORS_WEBHOOK_SECRET`, and check that the `ping` under Recent deliveries got a 200. On the first delivery for a sponsor who is on Pro here, check that `sponsorship.node_id` equals `external_id` in that user's `entitlements` row. If the two forms differ, cancellations still work but take up to three days.

Verify anonymous `/api/v1/me`, local viewing with no external requests, both sign-in methods, a scrubbed upload, the source panel, share rotation, deletion and admin access. Set the production environment variable `PRODUCTION_LIVE=true` in GitHub to enable public HTTP smoke checks on subsequent releases.

## Recovery

A D1 restore also brings back access tokens that users revoked after the recovery point. After any restore, delete every `api_tokens` row created before it so users must issue new tokens.

If a release fails, check which Workers changed before retrying. In Cloudflare **Workers & Pages → Deployments**, roll back only the affected Workers to the recorded compatible versions. Verify both hosts and the hourly trigger again. Worker rollback does not undo D1 migrations, secret changes or R2 writes. Prefer a corrective migration for database changes. Review data loss and writes since the recovery point before any restore.
