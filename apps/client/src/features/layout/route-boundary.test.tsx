import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import type { ReactElement } from "react";
import { RouteBoundary } from "./route-boundary";
import { CHUNK_RELOAD_KEY, lazyWithReload } from "./lazy-with-reload";
import { SourceOfferScope } from "@/features/public/components/source-code-link";
import { SOURCE_CODE_URL } from "@/features/public/source-offer";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

beforeAll(() => {
  // jsdom has no matchMedia; MantineProvider reads it for the color scheme.
  if (!window.matchMedia) {
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
});

// The real browser env, with window.location.reload and navigator.onLine replaced: the lazies below use
// lazyWithReload's DEFAULT env, so these tests also prove its wiring.
const realLocation = window.location;
const reload = vi.fn();
let online = true;

const staleChunk = () =>
  Promise.reject(new TypeError("Failed to fetch dynamically imported module: /assets/old.js"));

function GoTo({ path }: { path: string }) {
  const navigate = useNavigate();
  return <button onClick={() => navigate(path)}>go {path}</button>;
}

function renderAt(path: string, routes: ReactElement, wrap = (n: ReactElement) => n) {
  return render(
    <MantineProvider env="test">
      <MemoryRouter initialEntries={[path]}>
        <GoTo path="/ok" />
        {wrap(<RouteBoundary>{routes}</RouteBoundary>)}
      </MemoryRouter>
    </MantineProvider>,
  );
}

const tick = () => act(async () => {});
const sourceLinks = () => screen.queryAllByRole("link", { name: /^Source code/ });

describe("RouteBoundary", () => {
  beforeEach(() => {
    reload.mockReset();
    online = true;
    window.sessionStorage.clear();
    Object.defineProperty(window, "location", {
      value: { href: realLocation.href, origin: realLocation.origin, pathname: "/", reload },
      writable: true,
      configurable: true,
    });
    vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
    // React logs every error a boundary catches; keep the run quiet.
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(window, "location", {
      value: realLocation,
      writable: true,
      configurable: true,
    });
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it("shows the app's loader while a lazy route's chunk loads, then the route", async () => {
    type Mod = { default: () => ReactElement };
    let resolve!: (m: Mod) => void;
    const Slow = lazyWithReload(() => new Promise<Mod>((r) => (resolve = r)));
    renderAt(
      "/slow",
      <Routes>
        <Route path="/slow" element={<Slow />} />
      </Routes>,
    );
    expect(screen.getByRole("status", { name: "Loading…" })).toBeTruthy();

    await act(async () => resolve({ default: () => <p>slow page</p> }));
    expect(screen.getByText("slow page")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading…" })).toBeNull();
  });

  it("a chunk that fails again inside the reload window shows the Reload screen, not a blank page", async () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now() - 1_000)); // reloaded 1 s ago
    const Broken = lazyWithReload(staleChunk);
    renderAt(
      "/broken",
      <Routes>
        <Route path="/broken" element={<Broken />} />
      </Routes>,
    );

    const button = await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText("Failed to load page. An error occurred.")).toBeTruthy();
    expect(reload).not.toHaveBeenCalled(); // the loop guard held

    fireEvent.click(button);
    expect(reload).toHaveBeenCalledTimes(1); // the user's reload is unconditional
  });

  it("an ordinary route that throws while rendering shows the Reload screen", async () => {
    function Throws(): ReactElement {
      throw new Error("render failed");
    }
    renderAt(
      "/throws",
      <Routes>
        <Route path="/throws" element={<Throws />} />
      </Routes>,
    );

    await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText("Failed to load page. An error occurred.")).toBeTruthy();
    expect(reload).not.toHaveBeenCalled();
  });

  it("the error screen links to the root, which leaves the failed route", async () => {
    function Throws(): ReactElement {
      throw new Error("render failed");
    }
    renderAt(
      "/throws",
      <Routes>
        <Route path="/" element={<div>root</div>} />
        <Route path="/throws" element={<Throws />} />
      </Routes>,
    );

    const home = await screen.findByRole("link", { name: "Go to homepage" });
    expect(home.getAttribute("href")).toBe("/");
    fireEvent.click(home);
    expect(await screen.findByText("root")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("on the root itself the error screen offers no homepage link (it would do nothing)", async () => {
    function Throws(): ReactElement {
      throw new Error("render failed");
    }
    renderAt(
      "/",
      <Routes>
        <Route path="/" element={<Throws />} />
      </Routes>,
    );

    await screen.findByRole("button", { name: "Reload" });
    expect(screen.queryByRole("link", { name: "Go to homepage" })).toBeNull();
  });

  it("the error screen is an alert, so a screen reader announces it (the source offer stays outside)", async () => {
    online = false;
    const Broken = lazyWithReload(staleChunk);
    renderAt(
      "/broken",
      <Routes>
        <Route path="/broken" element={<Broken />} />
      </Routes>,
    );
    await screen.findByRole("button", { name: "Reload" });

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Failed to load page. An error occurred.");
    expect(alert.contains(screen.getByRole("button", { name: "Reload" }))).toBe(true);
    expect(alert.contains(screen.getByRole("contentinfo"))).toBe(false);
  });

  it("offline: never reloads by itself, leaves the stamp unset and shows the Reload screen", async () => {
    online = false;
    const Broken = lazyWithReload(staleChunk);
    renderAt(
      "/broken",
      <Routes>
        <Route path="/broken" element={<Broken />} />
      </Routes>,
    );

    await screen.findByRole("button", { name: "Reload" });
    expect(reload).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBeNull();
  });

  it("online, first failure: reloads once and keeps the loader up (no Reload screen)", async () => {
    const Broken = lazyWithReload(staleChunk);
    renderAt(
      "/broken",
      <Routes>
        <Route path="/broken" element={<Broken />} />
      </Routes>,
    );
    await tick();
    await tick();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status", { name: "Loading…" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("navigating to another path clears the error (resetKeys = pathname)", async () => {
    online = false;
    const Broken = lazyWithReload(staleChunk);
    renderAt(
      "/broken",
      <Routes>
        <Route path="/broken" element={<Broken />} />
        <Route path="/ok" element={<p>ok page</p>} />
      </Routes>,
    );
    await screen.findByRole("button", { name: "Reload" });

    fireEvent.click(screen.getByRole("button", { name: "go /ok" }));
    expect(await screen.findByText("ok page")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("the error screen carries one source offer in a contentinfo footer", async () => {
    online = false;
    const Broken = lazyWithReload(staleChunk);
    renderAt(
      "/broken",
      <Routes>
        <Route path="/broken" element={<Broken />} />
      </Routes>,
    );
    await screen.findByRole("button", { name: "Reload" });

    const links = sourceLinks();
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe(SOURCE_CODE_URL);
    expect(screen.getByRole("contentinfo").contains(links[0])).toBe(true);
  });

  it("inside a shell that already offers the source, the error screen adds none", async () => {
    online = false;
    const Broken = lazyWithReload(staleChunk);
    renderAt(
      "/broken",
      <Routes>
        <Route path="/broken" element={<Broken />} />
      </Routes>,
      (n) => <SourceOfferScope>{n}</SourceOfferScope>,
    );
    await screen.findByRole("button", { name: "Reload" });
    expect(sourceLinks()).toHaveLength(0);
  });
});

describe("App.tsx wiring (upstream seam)", () => {
  it("wraps <Routes> directly in <RouteBoundary>, inside the router", () => {
    // A variable, not a literal: Vite rewrites `new URL("<literal>", import.meta.url)` as an asset URL.
    const appPath = "../../App.tsx";
    const app = readFileSync(fileURLToPath(new URL(appPath, import.meta.url)), "utf8");
    expect(app).toMatch(
      /^import\s*\{\s*RouteBoundary\s*\}\s*from\s*["']@\/features\/layout\/route-boundary["'];/m,
    );
    expect(app).toMatch(/return \(\s*<RouteBoundary>\s*<Routes>[\s\S]*<\/Routes>\s*<\/RouteBoundary>\s*\);/);
    expect(app).not.toMatch(/<Suspense\b/);
  });
});
