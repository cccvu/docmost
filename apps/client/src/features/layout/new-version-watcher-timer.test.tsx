// #756: a tab that stays visible and focused through a deploy gets no focus or visibilitychange event, so the
// watcher also ticks while the document is visible; the checker's throttle (NEW_VERSION_PROBE_INTERVAL_MS)
// decides whether a tick probes. Own file: startNewVersionWatcher is a module singleton, and each test here
// imports a fresh instance.
import { describe, it, expect, vi, afterEach } from "vitest";

const show = vi.hoisted(() => vi.fn());
vi.mock("@mantine/notifications", () => ({
  notifications: { show: (o: unknown) => show(o) },
}));
vi.mock("i18next", () => ({ default: { t: (key: string) => key } }));

const html = (hash: string) =>
  `<!doctype html><html><head><script type="module" crossorigin src="/assets/index-${hash}.js"></script></head></html>`;

let script: HTMLScriptElement | null = null;

afterEach(() => {
  script?.remove();
  script = null;
  show.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
});

async function start() {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  script = document.createElement("script");
  script.type = "module";
  script.setAttribute("src", "/assets/index-old.js");
  document.head.appendChild(script);
  const fetchMock = vi.fn(
    async (_input: string, _init?: RequestInit) =>
      new Response(html("new"), { headers: { "content-type": "text/html" } }),
  );
  vi.stubGlobal("fetch", fetchMock);
  vi.resetModules();
  const watcher = await import("./new-version-watcher");
  const { NEW_VERSION_PROBE_INTERVAL_MS } = await import("./new-version-check");
  watcher.startNewVersionWatcher();
  return { fetchMock, interval: NEW_VERSION_PROBE_INTERVAL_MS };
}

describe("startNewVersionWatcher periodic check (#756)", () => {
  it("a visible tab with no focus or visibility event probes on its own and nudges after two probes", async () => {
    const { fetchMock, interval } = await start();
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(interval);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(show).not.toHaveBeenCalled();

    // The throttle, not the tick, sets the pace: one probe per interval, however often the tick runs.
    await vi.advanceTimersByTimeAsync(interval);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3 * interval);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a hidden tab does not probe on the tick", async () => {
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    const { fetchMock, interval } = await start();
    await vi.advanceTimersByTimeAsync(3 * interval);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
