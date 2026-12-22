import { describe, expect, it } from "vitest";
import { createTurnstileVerifier, TURNSTILE_VERIFY_URL } from "../src/turnstile";

function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: { url: string; body: URLSearchParams }[] = [];
  const impl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: new URLSearchParams(init?.body as URLSearchParams) });
    return respond();
  };
  return { impl, calls };
}

describe("createTurnstileVerifier", () => {
  it("posts form-encoded secret/response/remoteip and returns success", async () => {
    const f = fakeFetch(() => Response.json({ success: true }));
    const v = createTurnstileVerifier("sek", f.impl);
    expect(await v.verify("tok", "1.2.3.4")).toBe(true);
    expect(f.calls[0]?.url).toBe(TURNSTILE_VERIFY_URL);
    expect(Object.fromEntries(f.calls[0]?.body ?? [])).toEqual({
      secret: "sek",
      response: "tok",
      remoteip: "1.2.3.4",
    });
    await v.verify("tok", null);
    expect(f.calls[1]?.body.has("remoteip")).toBe(false);
  });

  it("fails closed on rejection, bad status, network errors and empty tokens", async () => {
    expect(
      await createTurnstileVerifier("s", fakeFetch(() => Response.json({ success: false })).impl).verify(
        "t",
        null,
      ),
    ).toBe(false);
    expect(
      await createTurnstileVerifier("s", fakeFetch(() => new Response("x", { status: 500 })).impl).verify(
        "t",
        null,
      ),
    ).toBe(false);
    const boom = fakeFetch(() => {
      throw new Error("net");
    });
    expect(await createTurnstileVerifier("s", boom.impl).verify("t", null)).toBe(false);
    const empty = fakeFetch(() => Response.json({ success: true }));
    expect(await createTurnstileVerifier("s", empty.impl).verify("", null)).toBe(false);
    expect(empty.calls).toHaveLength(0);
  });
});
