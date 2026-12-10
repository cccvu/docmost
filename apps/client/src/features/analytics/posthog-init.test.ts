import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { gunzipSync } from "node:zlib";

// Drives the real posthog-js (the pinned version) in jsdom: every request it makes is recorded, so the assertions
// cover what the library really emits and persists, not a hand-built event shape.
vi.mock("@/lib/config.ts", () => ({
  getPostHogHost: () => "https://ph.example",
  getPostHogKey: () => "key",
}));

const SECRET = "SECRET-sign-in-token";
const CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

let sent: { url: string; body: string }[];

async function load() {
  const { default: posthog } = await import("posthog-js");
  const init = posthog.init.bind(posthog);
  // Unbatched, so each capture is sent at once; every other option is initPostHog()'s own.
  const spy = vi
    .spyOn(posthog, "init")
    .mockImplementation((token, config, name) =>
      init(token, { ...config, request_batching: false }, name),
    );
  const mod = await import("./posthog-init");
  return { posthog, spy, ...mod };
}

// A body may be gzip or base64 (`data=…`) encoded; decode it, so a substring check never passes on encoded bytes.
async function decode(body: BodyInit | null | undefined): Promise<string> {
  if (body == null) return "";
  const bytes =
    typeof body === "string"
      ? Buffer.from(body)
      : Buffer.from(
          new Uint8Array(
            body instanceof Blob
              ? await body.arrayBuffer()
              : (body as ArrayBuffer),
          ),
        );
  const text =
    bytes[0] === 0x1f && bytes[1] === 0x8b
      ? gunzipSync(bytes).toString()
      : bytes.toString();
  const base64 = /^data=([^&]*)/.exec(text);
  return base64
    ? Buffer.from(decodeURIComponent(base64[1]), "base64").toString()
    : text;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

function stored(): string {
  return [
    decodeURIComponent(document.cookie),
    JSON.stringify({ ...localStorage }),
    JSON.stringify({ ...sessionStorage }),
  ].join("\n");
}

function clearStorage(): void {
  localStorage.clear();
  sessionStorage.clear();
  for (const cookie of document.cookie.split(";")) {
    const name = cookie.split("=")[0].trim();
    if (name)
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  }
}

beforeEach(() => {
  clearStorage();
  sent = [];
  Object.defineProperty(window.navigator, "userAgent", {
    value: CHROME_UA,
    configurable: true,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push({ url: String(url), body: await decode(init?.body) });
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  window.history.replaceState(null, "", "/login/verify");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const events = () =>
  sent
    .filter((r) => r.url.includes("/e/"))
    .map((r) => JSON.parse(r.body) as Record<string, any>);

// posthog-js is one singleton for the whole file (an external dependency survives vi.resetModules), so the
// scenario is one ordered flow.
describe("posthog never sends or stores a URL fragment", () => {
  it("waits for an address without a fragment, then scrubs events, persisted records and /flags", async () => {
    window.history.replaceState(null, "", `/login/verify#token=${SECRET}`);
    const { posthog, spy, initPostHog } = await load();

    expect(initPostHog()).toBe(false);
    await settle();
    expect(spy).not.toHaveBeenCalled();
    expect(posthog.__loaded).toBeFalsy();
    expect(sent).toEqual([]);
    expect(stored()).not.toContain(SECRET);

    window.history.replaceState(null, "", "/login/verify");
    expect(initPostHog()).toBe(true);
    expect(initPostHog()).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    await settle();

    // The worst case after init: the address gains a fragment, and a reset makes posthog record a new session and
    // new initial person info from it.
    window.history.replaceState(null, "", `/login/verify?a=1#token=${SECRET}`);
    posthog.reset();
    // First capture after the reset, so its `$set_once` is built from records persisted with the fragment. An
    // identified person's events carry `$set_once` (PosthogUser identifies the signed-in user).
    posthog.identify("user-1");
    posthog.capture("$pageview");
    // The shape posthog's heatmaps send: the buffer is keyed by `location.href`.
    posthog.capture("$$heatmap", {
      $heatmap_data: {
        [window.location.href]: [{ x: 1 }],
        "http://localhost:3000/login/verify?a=1#other": [{ x: 2 }],
      },
    });
    posthog.reloadFeatureFlags();
    await settle();

    expect(JSON.stringify(sent)).not.toContain(SECRET);
    expect(stored()).not.toContain(SECRET);

    // Non-vacuous: the library really sent each URL-bearing field, with its path and query kept.
    const clean = "http://localhost:3000/login/verify?a=1";
    const pageview = events()
      .filter((e) => e.event === "$pageview")
      .at(-1);
    expect(pageview?.properties.$current_url).toBe(clean);
    expect(pageview?.properties.$session_entry_url).toBe(clean);
    const identify = events().find((e) => e.event === "$identify");
    expect(identify?.$set_once.$initial_current_url).toBe(clean);
    expect(identify?.$set_once.$current_url).toBe(clean);
    const heatmap = events().find((e) => e.event === "$$heatmap");
    expect(heatmap?.properties.$heatmap_data).toEqual({
      [clean]: [{ x: 1 }, { x: 2 }],
    });
    const flags = sent.filter((r) => r.url.includes("/flags")).at(-1);
    expect(
      JSON.parse(flags?.body ?? "{}").person_properties?.$initial_current_url,
    ).toBe(clean);
    expect(stored()).toContain(clean);
  });
});
