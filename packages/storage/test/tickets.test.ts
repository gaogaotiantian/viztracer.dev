import { TICKET_TTL_SECONDS } from "@vt/contracts";
import { describe, expect, it } from "vitest";
import { createTicketService, mintTicketPair, parseTicketKeys } from "../src";

const K1 = "secret-one-0123456789abcdef";
const K0 = "secret-zero-0123456789abcdef";
const NOW = 1_800_000_000_000;
const payload = {
  tid: "tr_0123456789ABCDEFG",
  key: "traces/tr_0123456789ABCDEFG.json.gz",
  act: "view" as const,
};

describe("parseTicketKeys", () => {
  it("first key signs, all verify", () => {
    const k = parseTicketKeys(`k1:${K1}, k0:${K0}`);
    expect(k.active.kid).toBe("k1");
    expect(k.all.map((x) => x.kid)).toEqual(["k1", "k0"]);
  });
  it("rejects empty, duplicate kids and short secrets", () => {
    expect(() => parseTicketKeys("")).toThrow();
    expect(() => parseTicketKeys(`k1:${K1},k1:${K0}`)).toThrow(/duplicate/);
    expect(() => parseTicketKeys("k1:short")).toThrow(/shorter/);
    expect(() => parseTicketKeys(K1)).toThrow();
  });
});

describe("ticket service", () => {
  const exp = Math.floor(NOW / 1000) + 300;
  const svc = createTicketService(`k1:${K1},k0:${K0}`, { now: () => NOW });

  it("signs and verifies", async () => {
    const t = await svc.sign({ ...payload, exp });
    expect(t.split(".")).toHaveLength(4);
    expect(t.startsWith("v1.k1.")).toBe(true);
    expect(await svc.verify(t, "view")).toMatchObject({
      tid: payload.tid,
      key: payload.key,
      act: "view",
      exp,
    });
  });

  it("verifies tickets minted with the previous key, and signs with the new one", async () => {
    const old = await createTicketService(`k0:${K0}`, { now: () => NOW }).sign({ ...payload, exp });
    expect(old.startsWith("v1.k0.")).toBe(true);
    expect(await svc.verify(old, "view")).not.toBeNull();
    // rotated-out key: only k1 configured -> unknown kid
    expect(await createTicketService(`k1:${K1}`).verify(old, "view", 0)).toBeNull();
  });

  it("rejects tampered payload, MAC and kid", async () => {
    const t = await svc.sign({ ...payload, exp });
    const [v, kid, body, mac] = t.split(".") as [string, string, string, string];
    const forged = btoa(JSON.stringify({ v: 1, ...payload, key: "traces/tr_ZZZZZZZZZZZZZZZZZ.json.gz", exp }))
      .replace(/=+$/, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    expect(await svc.verify([v, kid, forged, mac].join("."), "view")).toBeNull();
    const flipped = `${mac.slice(0, -2)}${mac.endsWith("AA") ? "BB" : "AA"}`;
    expect(await svc.verify([v, kid, body, flipped].join("."), "view")).toBeNull();
    expect(await svc.verify([v, "k0", body, mac].join("."), "view")).toBeNull();
    expect(await svc.verify("garbage", "view")).toBeNull();
    expect(await svc.verify("v1.k1..", "view")).toBeNull();
    expect(await svc.verify("", "view")).toBeNull();
  });

  it("rejects expired tickets and the wrong act", async () => {
    const t = await svc.sign({ ...payload, exp });
    expect(await svc.verify(t, "view", exp)).toBeNull();
    expect(await svc.verify(t, "view", exp - 1)).not.toBeNull();
    expect(await svc.verify(t, "download")).toBeNull();
  });

  it("mints a view/download pair", async () => {
    const pair = await mintTicketPair(svc, {
      traceId: payload.tid,
      r2Key: payload.key,
      filename: "my-trace",
      now: NOW,
    });
    expect(pair.expiresAt).toBe(Math.floor(NOW / 1000) * 1000 + TICKET_TTL_SECONDS * 1000);
    expect(await svc.verify(pair.viewTicket, "view")).not.toBeNull();
    expect(await svc.verify(pair.downloadTicket, "download")).toMatchObject({ fn: "my-trace" });
    expect(await svc.verify(pair.viewTicket, "download")).toBeNull();
  });
});
