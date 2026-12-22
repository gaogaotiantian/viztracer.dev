// HMAC capability tickets (PLAN §12.2): "v1.<kid>.<b64url(JSON payload)>.<b64url(MAC)>".
// MAC = HMAC-SHA256(secret(kid), UTF8("v1." + kid + "." + b64urlPayload)). Verification is local (0 DB hits) and
// constant-time (SubtleCrypto `verify`). Works in workerd and browsers: only Web APIs.
import {
  base64UrlDecode,
  base64UrlEncode,
  type Clock,
  TICKET_TTL_SECONDS,
  type TicketPayload,
  TicketPayloadSchema,
  type TicketService,
  utf8Encode,
} from "@vt/contracts";

export interface TicketKey {
  kid: string;
  secret: string;
}

export interface TicketKeys {
  /** First key in the env string: signs new tickets. */
  active: TicketKey;
  /** Every configured key (including the active one): accepted when verifying. */
  all: TicketKey[];
}

const KID_RE = /^[A-Za-z0-9_-]{1,16}$/;
export const MIN_TICKET_SECRET_CHARS = 16;

/** Parse `"k1:<secret1>[,k0:<secret0>]"`. Throws `Error` on empty input, bad/duplicate kids or short secrets. */
export function parseTicketKeys(raw: string): TicketKeys {
  const entries = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (entries.length === 0) throw new Error("TICKET_HMAC_KEYS is empty");
  const all: TicketKey[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const idx = entry.indexOf(":");
    if (idx <= 0) throw new Error("TICKET_HMAC_KEYS entries must look like <kid>:<secret>");
    const kid = entry.slice(0, idx);
    const secret = entry.slice(idx + 1);
    if (!KID_RE.test(kid)) throw new Error("TICKET_HMAC_KEYS contains an invalid kid");
    if (seen.has(kid)) throw new Error(`TICKET_HMAC_KEYS contains duplicate kid ${kid}`);
    if (secret.length < MIN_TICKET_SECRET_CHARS) {
      throw new Error(`TICKET_HMAC_KEYS secret for ${kid} is shorter than ${MIN_TICKET_SECRET_CHARS} chars`);
    }
    seen.add(kid);
    all.push({ kid, secret });
  }
  const [active] = all;
  if (!active) throw new Error("TICKET_HMAC_KEYS is empty");
  return { active, all };
}

export interface TicketServiceOptions {
  now?: Clock;
}

export function createTicketService(keys: string, opts: TicketServiceOptions = {}): TicketService {
  const parsed = parseTicketKeys(keys);
  const now = opts.now ?? Date.now;
  const cryptoKeys = new Map<string, Promise<CryptoKey>>();
  for (const { kid, secret } of parsed.all) {
    cryptoKeys.set(
      kid,
      crypto.subtle.importKey("raw", utf8Encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
        "verify",
      ]),
    );
  }
  const keyFor = (kid: string): Promise<CryptoKey> | undefined => cryptoKeys.get(kid);

  return {
    async sign(payload) {
      const full: TicketPayload = TicketPayloadSchema.parse({ v: 1, ...payload });
      const { kid } = parsed.active;
      const key = await keyFor(kid);
      if (!key) throw new Error("active ticket key missing");
      const body = base64UrlEncode(utf8Encode(JSON.stringify(full)));
      const signingInput = `v1.${kid}.${body}`;
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8Encode(signingInput)));
      return `${signingInput}.${base64UrlEncode(mac)}`;
    },

    async verify(token, expectedAct, nowSec) {
      try {
        if (typeof token !== "string" || token.length > 2048) return null;
        const parts = token.split(".");
        if (parts.length !== 4) return null;
        const [version, kid, body, macPart] = parts as [string, string, string, string];
        if (version !== "v1") return null;
        const keyPromise = keyFor(kid);
        if (!keyPromise) return null;
        const key = await keyPromise;
        const ok = await crypto.subtle.verify(
          "HMAC",
          key,
          base64UrlDecode(macPart),
          utf8Encode(`v1.${kid}.${body}`),
        );
        if (!ok) return null;
        const json: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(base64UrlDecode(body)),
        );
        const res = TicketPayloadSchema.safeParse(json);
        if (!res.success) return null;
        const t = nowSec ?? Math.floor(now() / 1000);
        if (res.data.exp <= t || res.data.act !== expectedAct) return null;
        return res.data;
      } catch {
        return null;
      }
    },
  };
}

export interface MintTicketPairInput {
  traceId: string;
  r2Key: string;
  /** Download file name stem (validated by `TicketPayloadSchema.fn`). */
  filename?: string;
  ttlSeconds?: number;
  /** Epoch milliseconds. */
  now: number;
}

export interface TicketPair {
  viewTicket: string;
  downloadTicket: string;
  /** Epoch milliseconds when both tickets expire. */
  expiresAt: number;
}

export async function mintTicketPair(
  tickets: TicketService,
  input: MintTicketPairInput,
): Promise<TicketPair> {
  const ttl = input.ttlSeconds ?? TICKET_TTL_SECONDS;
  const exp = Math.floor(input.now / 1000) + ttl;
  const base = { tid: input.traceId, key: input.r2Key, exp };
  const [viewTicket, downloadTicket] = await Promise.all([
    tickets.sign({ ...base, act: "view" }),
    tickets.sign({
      ...base,
      act: "download",
      ...(input.filename === undefined ? {} : { fn: input.filename }),
    }),
  ]);
  return { viewTicket, downloadTicket, expiresAt: exp * 1000 };
}
