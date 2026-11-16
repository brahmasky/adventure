// The auth gateway (127.0.0.1:18766) and vault (:18765) as the test suite sees them. Shapes are those captured from omp 18.19.0.
// State lives on globalThis so the setup file and a test file share it whichever module instance each got.
export const FIXTURE_GATEWAY_TOKEN = "test-gateway-token-0123456789";
export type GatewayFixtureMode = "healthy" | "down" | "unauthorized";
interface FixtureState { mode: GatewayFixtureMode; version: string | undefined; providers: string[]; vaultOk: boolean; calls: string[] }
const ALL_PROVIDERS = ["anthropic", "openai-codex", "google-antigravity", "kimi-code"];
const fresh = (): FixtureState => ({ mode: "healthy", version: undefined, providers: ALL_PROVIDERS, vaultOk: true, calls: [] });
const slot = globalThis as unknown as { __hougeGatewayFixture?: FixtureState };
const state = (): FixtureState => (slot.__hougeGatewayFixture ??= fresh());

/** Makes the fixture answer down (connection refused), unauthorized (401 on /v1/models), or healthy; optionally a version, providers, a failing vault. */
export function setGatewayFixture(o: Partial<Omit<FixtureState, "calls">>): void { Object.assign(state(), o); }
export function resetGatewayFixture(): void { slot.__hougeGatewayFixture = fresh(); }
/** Every `<port><path>` the suite requested since the last reset. */
export const gatewayFixtureCalls = (): string[] => state().calls;

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function answer(u: URL, init: RequestInit | undefined): Response {
  const f = state();
  f.calls.push(`${u.port}${u.pathname}`);
  if (f.mode === "down") throw new TypeError("fetch failed");
  if (u.port === "18765") return f.vaultOk ? json(200, { ok: true }) : json(500, { error: "vault" });
  if (u.pathname !== "/v1/models") return json(200, { ok: true, ...(f.version !== undefined ? { version: f.version } : {}) });
  const bearer = new Headers(init?.headers).get("authorization");
  if (f.mode === "unauthorized" || bearer !== `Bearer ${FIXTURE_GATEWAY_TOKEN}`) return json(401, { error: "unauthorized" });
  return json(200, { object: "list", data: f.providers.map((p) => ({ id: `${p}/m`, object: "model", owned_by: p })) });
}

/** `realFetch` with the two gateway ports answered by the fixture. */
export function gatewayGuardedFetch(realFetch: typeof fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let u: URL | null = null;
    try { u = new URL(raw); } catch { /* relative or malformed: not ours */ }
    if (u !== null && (u.hostname === "127.0.0.1" || u.hostname === "localhost") && (u.port === "18766" || u.port === "18765")) return answer(u, init);
    return realFetch(input, init);
  }) as typeof fetch;
}
