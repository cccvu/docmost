import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { atom } from "jotai";
import type { ReactNode } from "react";

// wiki-v2 #973: the shared-page shell (upstream-owned, seam §10) carries the AGPL §13 source offer for every reader:
// before the share loads, with or without licensed features (the brand pill's EE gate never gates it), and once
// only when the page inside it is the 404. Rendered through the real ShareShell and Error404. NOT upstream Docmost code.

const share = vi.hoisted(() => {
  // The sidebar atoms read localStorage when their module loads, before any hook runs.
  const mem = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (k: string) => (mem.has(k) ? (mem.get(k) as string) : null),
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
    key: () => null,
    length: 0,
  } as Storage;
  return { data: undefined as unknown };
});

vi.mock("@/features/share/queries/share-query.ts", () => ({
  useGetSharedPageTreeQuery: () => ({ data: share.data }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock("react-helmet-async", () => ({ Helmet: () => null }));
vi.mock("@/features/announcements/use-announcement.ts", () => ({
  useAnnouncement: () => ({ visible: false }),
  shellHeaderHeight: () => 56,
}));
vi.mock("@/features/announcements/announcement-banner.tsx", () => ({
  AnnouncementBanner: () => null,
}));
vi.mock("@/components/theme-toggle.tsx", () => ({ ThemeToggle: () => null }));
vi.mock("@/features/public/components/public-auth-buttons.tsx", () => ({
  PublicAuthButtons: () => null,
}));
vi.mock("@/features/share/components/shared-tree.tsx", () => ({ default: () => null }));
vi.mock("@/features/editor/components/table-of-contents/table-of-contents.tsx", () => ({
  TableOfContents: () => null,
}));
vi.mock("@/features/editor/atoms/editor-atoms.ts", () => ({ readOnlyEditorAtom: atom(null) }));
vi.mock("@/features/search/components/search-control.tsx", () => ({
  SearchControl: () => null,
  SearchMobileControl: () => null,
}));
vi.mock("@/features/search/components/share-search-spotlight.tsx", () => ({
  ShareSearchSpotlight: () => null,
}));
vi.mock("@/features/search/constants", () => ({ shareSearchSpotlight: { open: () => {} } }));
vi.mock("@/features/share/components/share-branding.tsx", () => ({
  default: () => <div data-testid="share-branding" />,
}));
vi.mock("@/features/share/utils", () => ({ buildSharedPageTree: () => null }));
vi.mock("@/lib/config.ts", () => ({ getAppName: () => "Wiki" }));

import ShareShell from "@/features/share/components/share-shell";
import { Error404 } from "@/components/ui/error-404";
import { SOURCE_CODE_URL } from "../source-offer";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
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

afterEach(() => {
  cleanup();
  share.data = undefined;
});

function renderShare(child: ReactNode = <p>shared page body</p>) {
  return render(
    <MantineProvider env="test">
      <MemoryRouter initialEntries={["/share/abc/p/page-1"]}>
        <Routes>
          <Route
            path="/share/:shareId/p/:pageSlug"
            element={<ShareShell>{child}</ShareShell>}
          />
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
}

const sourceLinks = () => screen.queryAllByRole("link", { name: /^Source code/ });

function expectOneOffer() {
  const links = sourceLinks();
  expect(links).toHaveLength(1);
  expect(links[0].getAttribute("href")).toBe(SOURCE_CODE_URL);
  expect(links[0].getAttribute("target")).toBe("_blank");
  expect(links[0].getAttribute("rel")).toContain("noopener");
}

describe("ShareShell — the source offer (seam §10)", () => {
  it.each([
    ["before the share loads", undefined, false],
    ["with no licensed features (the brand pill shows)", { pageTree: [], features: [] }, true],
    ["with a licensed feature (the brand pill is hidden)", { pageTree: [], features: ["x"] }, false],
  ])("%s: one link to the public fork", (_, data, pill) => {
    share.data = data;
    renderShare();
    expectOneOffer();
    expect(screen.queryByTestId("share-branding") !== null).toBe(pill);
  });

  it("the page body reserves the first screen, so the footer starts below the fold and never shifts on load", () => {
    renderShare(<p>shared page body</p>);
    const footer = sourceLinks()[0].closest("footer") as HTMLElement;
    const body = screen.getByText("shared page body").parentElement as HTMLElement;
    expect(footer.previousElementSibling).toBe(body);
    expect(body.style.minHeight).toContain("100dvh");
    expect(body.style.minHeight).toContain("--app-shell-header-offset");
  });

  it("a share 404 inside the shell shows the offer exactly once", () => {
    share.data = { pageTree: [], features: [] };
    renderShare(<Error404 />);
    expect(screen.getByText("404 page not found")).toBeTruthy();
    expectOneOffer();
  });
});
