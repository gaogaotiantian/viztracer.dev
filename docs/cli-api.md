# HTTP API for command-line clients

This is the reference for tools that talk to viztracer.dev without a browser, such as the VizTracer
command line. A client signs in with a personal access token and then uses the same `/api/v1/*`
routes as the website.

Replace `https://viztracer.dev` with the staging origin when testing.

## Access tokens

A signed-in user creates a token at `https://viztracer.dev/settings` under **Access tokens** and
pastes it into the client. The token looks like `vt_pat_` followed by 43 characters. It is shown
once.

| Access         | Scopes                        | Allows                                                       |
| -------------- | ----------------------------- | ------------------------------------------------------------ |
| Read only      | `traces:read`                 | List, inspect and download the user's traces                 |
| Read and write | `traces:read`, `traces:write` | The above, plus upload, edit, share, rotate links and delete |

Tokens expire (30 days, 90 days or 1 year, chosen at creation) and can be deleted in Settings at any
time. A user can hold up to 10 tokens. Apart from signing in from the terminal (below), tokens cannot
be created or managed through this API.

Send the token on every request to the app origin:

```
Authorization: Bearer vt_pat_...
User-Agent: viztracer/<version>
```

Rules a client must follow:

- Never send `Authorization` to any other origin. Download URLs point at the viewer origin
  (`https://viewer.viztracer.dev`) and need no credentials. Do not forward the header on redirects.
- Do not send an `Origin` header. If one is present it must equal the app origin.
- A request with an `Authorization` header is always treated as a token request. A bad, expired or
  deleted token returns `401` even if a session cookie is also sent.
- Store the token like a password (for example in a file readable only by the user, or the
  `VIZTRACER_TOKEN` environment variable in CI).

Only the routes on this page accept a token. Everything else, including account deletion, token
management and admin routes, returns `403 FORBIDDEN`. Writes also need an account in good standing:
a suspended account can still read and download its own traces, but its public links return `404`
until the suspension is lifted. Download URLs issued before the suspension work until they expire.

## Sign in from the terminal: `vizcloud auth login`

A client can get a token without the user copying one by hand. This is the OAuth device flow: the
client shows a short code, the user approves it in a browser, and the client receives an ordinary
access token as described above. Pasted tokens keep working, and CI should keep using them.

Both requests below are anonymous `POST`s with `Content-Type: application/json`. Send no
`Authorization`, no `Cookie` and no `Origin` header.

1. **Start.** `POST /api/v1/device/code` with `{}` or `{ "scope": "traces:read" }`. The default
   scope is `traces:write` (read and write).

   ```json
   {
     "deviceCode": "…40 characters, keep secret…",
     "userCode": "ABCDEFGH",
     "verificationUri": "https://viztracer.dev/device",
     "expiresIn": 600,
     "interval": 5
   }
   ```

2. **Tell the user.** Print `verificationUri` and the code, grouped for reading, for example
   `ABCD-EFGH`. Opening the page in a browser is fine, but do not put the code in the URL. Never
   print or log `deviceCode`.

3. **Poll.** Every `interval` seconds, `POST /api/v1/device/token` with
   `{ "deviceCode": "…", "name": "laptop-name" }`. `name` is optional (default `VizTracer CLI`,
   at most 64 characters); it labels the token in the user's Settings. A poll that the server
   understood returns `200` with a `status`:

   | `status`                | Meaning                                        | Client                               |
   | ----------------------- | ---------------------------------------------- | ------------------------------------ |
   | `authorization_pending` | The user has not decided yet                   | Keep polling                         |
   | `slow_down`             | Polled sooner than `interval`                  | Add 5 seconds to the interval, go on |
   | `complete`              | Approved; `token` and `secret` are in the body | Stop; continue with step 4           |
   | `access_denied`         | The user denied the request                    | Stop                                 |
   | `expired_token`         | `expiresIn` seconds passed before `complete`   | Stop; offer to start again           |
   | `invalid_grant`         | Unknown code, or already used                  | Stop                                 |

   `complete` is returned at most once: `{ "status": "complete", "token": { …as in Settings… }, "secret": "vt_pat_…" }`.
   If that response is lost, start again; the user can delete the unused token in Settings.

4. **Confirm the account before saving the token.** Call `GET /api/v1/me` with the new secret and
   show `user.email`, for example "Signed in as alice@example.com". This matters: anyone who can
   see the code on the terminal can approve it with their own account, and the client would then
   upload the user's traces into that other account. Save the token only after showing the account,
   and ask for confirmation when running interactively.

Anything else is the usual error envelope (see Errors): `400 VALIDATION_ERROR` for a malformed
request (unknown fields in the start request are rejected), and `429 RATE_LIMITED` (both routes are
limited per IP address; wait for `Retry-After`). A poll can also fail after the user approved, with
`403 QUOTA_EXCEEDED` (the account already has 10 tokens), `403 ACCOUNT_SUSPENDED` or
`409 ACCOUNT_DELETING`. The code is used up in that case, so start again once the cause is fixed.
Tokens issued this way expire after 90 days.

## Errors

Every error from the app origin is JSON:

```json
{ "error": { "code": "QUOTA_EXCEEDED", "message": "...", "details": {}, "requestId": "..." } }
```

| Status | Code                           | Meaning for a client                                                                                           |
| ------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| 401    | `UNAUTHORIZED`                 | Token missing, malformed, expired or deleted. Ask the user for a new one.                                      |
| 403    | `FORBIDDEN`                    | Route not open to tokens, or the token lacks `details.requiredScope`.                                          |
| 403    | `ACCOUNT_SUSPENDED`            | The account cannot write.                                                                                      |
| 409    | `ACCOUNT_DELETING`             | The account is being deleted.                                                                                  |
| 403    | `INVALID_ORIGIN`               | An `Origin` header was sent that is not the app origin.                                                        |
| 400    | `VALIDATION_ERROR`             | Bad header, body or query. `details.issues` lists the fields when present.                                     |
| 400    | `INVALID_GZIP`                 | The body is not gzip.                                                                                          |
| 400    | `INVALID_TRACE_JSON`           | The decompressed data is not a trace (see Upload).                                                             |
| 400    | `CHECKSUM_MISMATCH`            | `X-Trace-Sha256` does not match the bytes received.                                                            |
| 413    | `FILE_TOO_LARGE`               | Compressed size is over the limit (`details.maxBytes`).                                                        |
| 413    | `DECOMPRESSION_LIMIT_EXCEEDED` | The uncompressed size the gzip trailer declares is over `limits.maxRawBytes`.                                  |
| 403    | `QUOTA_EXCEEDED`               | Stored trace limit (`details.limit: "traces"`) or storage safety cap (`"storage"`) reached; see `used`, `max`. |
| 429    | `RATE_LIMITED`                 | With `details.scope`: per-minute limit, retry after `Retry-After` seconds. Without it: the daily upload limit. |
| 451    | `BLOCKED_HASH`                 | This content was removed by moderation and cannot be uploaded.                                                 |
| 503    | `GUARDRAIL_ACTIVE`             | Uploads are paused site-wide. Reads and deletes still work.                                                    |
| 404    | `NOT_FOUND`                    | No such trace, or it is not the user's.                                                                        |

Responses from the viewer origin (downloads) are plain text on error: `403` for a bad or expired
ticket, `404` if the file is gone.

## Check the token: `GET /api/v1/me`

Needs any valid token. Without an `Authorization` header this route still answers `200`, with
`"user": null` and `"token": null`, so a client must check that `token` is not `null` to confirm it
is signed in.

```json
{
  "user": {
    "id": "...",
    "name": "...",
    "email": "...",
    "image": null,
    "isAdmin": false,
    "status": "active",
    "tier": "free"
  },
  "limits": {
    "maxRawBytes": 536870912,
    "maxCompressedBytes": 20971520,
    "maxUploadsPerDay": 15,
    "maxStoredTraces": 25,
    "maxTotalBytes": 107374182400,
    "retentionDays": 30,
    "...": "..."
  },
  "usage": { "usedBytes": 0, "traceCount": 0, "dailyUploadsUsed": 0 },
  "token": {
    "id": "tok_...",
    "name": "My laptop",
    "scopes": ["traces:read", "traces:write"],
    "expiresAt": 1800000000000
  }
}
```

Read the limits from here instead of hard-coding them. `isAdmin` is always `false` for a token.
Timestamps are Unix milliseconds.

`tier` is `"free"` or `"pro"` today. More tiers may be added, so treat a value you do not know as a
plan name to display, not as an error. The response also carries `tierSource`, `tierVerifiedAt` and
`githubLinked`, which the website uses; a client can ignore them. On a tier whose traces never expire,
`limits.retentionDays` is `null`.

`limits.maxTotalBytes` is only a safety cap, above what an account can store within its other limits, so do not
display it. The limits that matter are `maxStoredTraces` and `maxCompressedBytes`.

## Upload: `PUT /api/v1/uploads`

Needs `traces:write`. The body is the gzip-compressed trace, sent in one request.

| Header           | Value                                                          |
| ---------------- | -------------------------------------------------------------- |
| `Content-Type`   | `application/gzip`                                             |
| `Content-Length` | Exact size of the gzip body. Chunked uploads are not accepted. |
| `X-Trace-Sha256` | Lowercase hex SHA-256 of the gzip body                         |
| `X-Trace-Meta`   | Unpadded base64url of the UTF-8 JSON below                     |

```json
{
  "title": "result.json",
  "description": "",
  "tags": [],
  "hasSourceCode": true,
  "isScrubbed": false,
  "summary": { "viztracerVersion": "2.0.0" }
}
```

- `title`, `hasSourceCode` and `isScrubbed` are required. `title` is 1 to 120 characters. `description` is up to 500. Up to 10 `tags` of 1 to 24
  characters each.
- Set `hasSourceCode` to `true` when `metadata.viztracer_file_info.files` (or a legacy top-level
  `file_info.files`) is not empty. The server does not check this; the website relies on it to warn
  before a trace with source code is shared.
- `isScrubbed` is `true` only if the client removed source code or rewrote paths before uploading.
  The server stores the file as sent and does no scrubbing.
- `summary` is optional and every field in it is optional: `eventCount`, `durationMs`,
  `processCount`, `threadCount`, `viztracerVersion`, `overflow`.

The decompressed data must be a JSON object whose first 4096 bytes contain `"traceEvents"`.

`limits.maxCompressedBytes` is the size limit of the account's tier: check it after compressing. The
server enforces it. `limits.maxRawBytes` is a safety ceiling that is the same for every tier. The server
does not decompress the whole body to measure it; it only compares the size the gzip trailer declares.
A client must measure the uncompressed size itself and refuse a trace over `limits.maxRawBytes` before
uploading. A client that
downloads a trace must also cap the bytes it decompresses, because the stored size is only what the
uploader declared.

Response `201`:

```json
{
  "trace": {
    "id": "tr_...",
    "title": "result.json",
    "visibility": "private",
    "shareUrl": null,
    "compressedBytes": 12345,
    "expiresAt": 1800000000000,
    "...": "..."
  },
  "viewUrl": "https://viztracer.dev/t/tr_...",
  "shareUrl": null,
  "anonDeleteToken": null
}
```

Uploads are private. `viewUrl` opens the trace for its signed-in owner.

A trace's `expiresAt` is `null` when it never expires (the owner is on Pro). This applies wherever a
trace is returned: upload, list, get and update. A client must accept both a number and `null`.

An upload is not idempotent: every successful request creates a new trace. After a timeout, list
recent traces before retrying.

## List and inspect

Both need `traces:read`.

- `GET /api/v1/traces?limit=25&cursor=...&sort=created_desc&q=...&tag=...&visibility=...` returns
  `{ "items": [trace, ...], "nextCursor": "..." }`. `limit` is 1 to 50. Pass `nextCursor` back as
  `cursor` until it is `null`. `sort` is `created_desc`, `created_asc` or `size_desc`.
- `GET /api/v1/traces/:id` returns `{ "trace": trace, "viewCount": null }`.

## Download

Your own trace (needs `traces:read`):

1. `POST /api/v1/traces/:id/ticket` with no body returns
   `{ "viewUrl": "...", "downloadUrl": "https://viewer.viztracer.dev/dl/...", "expiresAt": ... }`.
2. `GET downloadUrl` without `Authorization` returns the `.json.gz` file. The URL works for 5
   minutes.

A trace someone shared, from a link like `https://viztracer.dev/s/<shareToken>` (no token needed):

1. `GET /api/v1/share/<shareToken>` returns `{ "trace": {...}, "viewUrl": "...", "downloadUrl": "...", "expiresAt": ... }`.
2. `GET downloadUrl` as above.

## Share, edit and delete

All need `traces:write`.

- `PATCH /api/v1/traces/:id` with `Content-Type: application/json` and any of `title`,
  `description`, `tags`, `visibility` (`"private"` or `"unlisted_link"`), `extendExpiry` (`true`
  resets the expiry to the full retention period). Returns `{ "trace": trace }`. Setting
  `visibility` to `"unlisted_link"` makes `trace.shareUrl` a public link; anyone with the link can
  view and download the trace.
- `POST /api/v1/traces/:id/share/rotate` with no body replaces the public link and returns
  `{ "shareUrl": "..." }`. The old link stops working. The trace must already be `"unlisted_link"`;
  a private trace returns `400 VALIDATION_ERROR`.
- `DELETE /api/v1/traces/:id` deletes the trace permanently and returns `204`.

## After a token is deleted

New requests fail at once. Download URLs already issued keep working until they expire (up to 5
minutes), and public links stay active until the owner rotates them or makes the trace private (or the account is
suspended, see above).
