import { describe, expect, it } from "vitest";
import type { GoogleApiDeps } from "../../src/capabilities/google-api.js";
import type { GoogleAuthClient } from "../../src/capabilities/google-auth.js";
import { getBodyExcerpt } from "../../src/mail/gmail-client.js";

// Spec 2026-11-25 §3.3: best effort. Any failure is null (the judge falls back to subject and snippet); never a throw, never more than 2,000 chars.
const auth: GoogleAuthClient = { getAccessToken: async () => "ya29.t", invalidate: () => undefined };
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
function deps(answer: (u: URL) => Response | Promise<Response>): { deps: GoogleApiDeps; urls: URL[] } {
  const urls: URL[] = [];
  const fetchImpl = (async (i: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.method ?? "GET").toBe("GET");
    const u = new URL(String(i)); urls.push(u); return answer(u);
  }) as typeof fetch;
  return { deps: { fetchImpl, now: () => new Date() }, urls };
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

describe("getBodyExcerpt", () => {
  it("fetches format=full and returns the text/plain part, cut at 2,000 characters", async () => {
    const d = deps(() => json({ id: "m1", payload: { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: b64(`Due 3 Dec ${"z".repeat(3000)}`) } }] } }));
    const text = await getBodyExcerpt("m1", d.deps, auth);
    expect(d.urls[0]!.pathname).toBe("/gmail/v1/users/me/messages/m1");
    expect(d.urls[0]!.searchParams.get("format")).toBe("full");
    expect(text?.startsWith("Due 3 Dec")).toBe(true);
    expect(text).toHaveLength(2000);
  });
  it("falls back to tag-stripped html", async () => {
    const d = deps(() => json({ payload: { mimeType: "text/html", body: { data: b64("<p>Pay <b>now</b></p>") } } }));
    expect((await getBodyExcerpt("m1", d.deps, auth))?.replace(/\s+/g, " ").trim()).toBe("Pay now");
  });
  it("null on a 404, a 500, no text part, an over-cap response and a thrown fetch", async () => {
    expect(await getBodyExcerpt("m1", deps(() => json({}, 404)).deps, auth)).toBeNull();
    expect(await getBodyExcerpt("m1", deps(() => json({}, 500)).deps, auth)).toBeNull();
    expect(await getBodyExcerpt("m1", deps(() => json({ payload: { mimeType: "image/png" } })).deps, auth)).toBeNull();
    const big = (n: number) => json({ id: "m1", payload: { mimeType: "text/plain", body: { data: b64("q".repeat(n)) } } });
    expect(await getBodyExcerpt("m1", deps(() => big(600_000)).deps, auth)).toBeNull(); // valid JSON over the 512 KB cap
    expect((await getBodyExcerpt("m1", deps(() => big(100_000)).deps, auth))?.length).toBe(2000); // same shape under the cap
    expect(await getBodyExcerpt("m1", deps(() => { throw new Error("socket"); }).deps, auth)).toBeNull();
  });
});

// ADR 0034 2.6 as amended: the excerpt is the one full-format read on the mail path; the shared client guard (gmail-client.test.ts) refuses it everywhere else.
describe("exactly one full read in src/mail", () => {
  it("names format=full once", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = new URL("../../src/mail/", import.meta.url);
    const hits = readdirSync(dir).filter((f) => f.endsWith(".ts")).flatMap((f) => readFileSync(new URL(f, dir), "utf8").match(/\["format", "full"\]/g) ?? []);
    expect(hits).toHaveLength(1);
  });
});
