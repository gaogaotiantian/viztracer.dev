import {
  type ApiTokenRecord,
  type ApiTokenRepo,
  ApiTokenScopeSchema,
  type CreateApiTokenInput,
  type CreateApiTokenResult,
  normalizeApiTokenScopes,
  type UserStatus,
} from "@vt/contracts";

interface ApiTokenRow {
  id: string;
  user_id: string;
  name: string;
  token_hint: string;
  scopes_json: string;
  expires_at: number;
  last_used_at: number | null;
  created_at: number;
}

const COLUMNS = "id, user_id, name, token_hint, scopes_json, expires_at, last_used_at, created_at";

/** Unreadable or empty stored scopes grant nothing (never widen access on bad data). */
function parseScopes(json: string): ApiTokenRecord["scopes"] {
  try {
    const parsed = ApiTokenScopeSchema.array().min(1).safeParse(JSON.parse(json));
    return parsed.success ? normalizeApiTokenScopes(parsed.data) : [];
  } catch {
    return [];
  }
}

function rowToToken(r: ApiTokenRow): ApiTokenRecord {
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    tokenHint: r.token_hint,
    scopes: parseScopes(r.scopes_json),
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
    createdAt: r.created_at,
  };
}

export function createApiTokenRepo(db: D1Database): ApiTokenRepo {
  const q = (sql: string, ...params: unknown[]) => db.prepare(sql).bind(...params);

  async function createIfUnderCap(input: CreateApiTokenInput): Promise<CreateApiTokenResult> {
    const scopes = normalizeApiTokenScopes(input.scopes);
    const res = await q(
      `INSERT INTO api_tokens (id, user_id, name, token_hash, token_hint, scopes_json, expires_at, last_used_at, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8
       WHERE EXISTS (SELECT 1 FROM user_profiles WHERE user_id = ?2 AND status = 'active')
         AND (SELECT COUNT(*) FROM api_tokens WHERE user_id = ?2) < ?9`,
      input.id,
      input.userId,
      input.name,
      input.tokenHash,
      input.tokenHint,
      JSON.stringify(scopes),
      input.expiresAt,
      input.now,
      input.maxTokens,
    ).run();
    if (res.meta.changes === 1) {
      return {
        ok: true,
        token: {
          id: input.id,
          userId: input.userId,
          name: input.name,
          tokenHint: input.tokenHint,
          scopes,
          expiresAt: input.expiresAt,
          lastUsedAt: null,
          createdAt: input.now,
        },
      };
    }
    // Diagnose which predicate failed (best effort: the state may have changed since the INSERT).
    const why = await q(
      `SELECT (SELECT status FROM user_profiles WHERE user_id = ?1) AS status,
              (SELECT COUNT(*) FROM api_tokens WHERE user_id = ?1) AS used`,
      input.userId,
    ).first<{ status: UserStatus | null; used: number }>();
    if (why?.status === "suspended") return { ok: false, code: "ACCOUNT_SUSPENDED" };
    if (why?.status !== "active") return { ok: false, code: "ACCOUNT_DELETING" };
    return { ok: false, code: "QUOTA_EXCEEDED", used: why.used, max: input.maxTokens };
  }

  async function listByUser(userId: string): Promise<ApiTokenRecord[]> {
    const res = await q(
      `SELECT ${COLUMNS} FROM api_tokens WHERE user_id = ?1 ORDER BY created_at DESC, id DESC`,
      userId,
    ).all<ApiTokenRow>();
    return res.results.map(rowToToken);
  }

  async function deleteOwned(userId: string, id: string): Promise<boolean> {
    const res = await q("DELETE FROM api_tokens WHERE id = ?1 AND user_id = ?2", id, userId).run();
    return res.meta.changes === 1;
  }

  async function findActiveByHash(tokenHash: string, now: number): Promise<ApiTokenRecord | null> {
    const row = await q(
      `SELECT ${COLUMNS} FROM api_tokens WHERE token_hash = ?1 AND expires_at > ?2`,
      tokenHash,
      now,
    ).first<ApiTokenRow>();
    return row ? rowToToken(row) : null;
  }

  async function touchLastUsed(id: string, now: number, minIntervalMs: number): Promise<void> {
    await q(
      "UPDATE api_tokens SET last_used_at = ?2 WHERE id = ?1 AND (last_used_at IS NULL OR last_used_at <= ?2 - ?3)",
      id,
      now,
      minIntervalMs,
    ).run();
  }

  return { createIfUnderCap, listByUser, deleteOwned, findActiveByHash, touchLastUsed };
}
