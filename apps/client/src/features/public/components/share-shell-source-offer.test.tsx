import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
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
  return { data: undefined as unknown, footerProps: [] as unknown[] };
});

vi.mock("@/features/public/components/source-code-link.tsx", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/public/components/source-code-link.tsx")>();
  return {
    ...actual,
    SourceCodeFooter: (props: { pb?: number | string }) => {
      share.footerProps.push(props);
      return <actual.SourceCodeFooter {...props} />;
    },
  };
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
  PublicAuthButtons: () => <i data-testid="auth-buttons" />,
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
  share.footerProps = [];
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
  expect(links[0].getAttribute("rel")).toBe("noopener noreferrer");
}

// wiki-v2 #1049: the header's right-hand group never wraps below the 56px header on a narrow phone.
it("ShareShell: the header's right-hand group (with the auth buttons) is nowrap", () => {
  renderShare();
  const group = screen.getByTestId("auth-buttons").closest(".mantine-Group-root") as HTMLElement;
  expect(group.style.getPropertyValue("--group-wrap")).toBe("nowrap");
});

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

  it("the page body reserves the first screen, so the footer starts at the fold and never shifts on load", () => {
    renderShare(<p>shared page body</p>);
    const footer = sourceLinks()[0].closest("footer") as HTMLElement;
    const body = screen.getByText("shared page body").parentElement as HTMLElement;
    expect(footer.previousElementSibling).toBe(body);
    // wiki-v2 #986: Main's min-height (100dvh) less the header offset and Main's TOP padding: the box's bottom edge is
    // then the fold. Main's bottom padding comes after the footer, so subtracting it too would put the footer
    // one padding above the fold. Both variables carry a 0rem fallback, which can only over-reserve.
    expect(body.style.minHeight).toBe(
      "calc(100dvh - var(--app-shell-header-offset, 0rem) - var(--app-shell-padding, 0rem))",
    );
  });

  it("the footer leaves room below the offer for the brand pill", () => {
    share.data = { pageTree: [], features: [] };
    renderShare();
    expect(screen.getByTestId("share-branding")).toBeTruthy();
    const footer = sourceLinks()[0].closest("footer") as HTMLElement;
    // SHARE_BRANDING_CLEARANCE (64px) through Mantine's rem() scale.
    expect(footer).toBeTruthy();
    // SHARE_BRANDING_CLEARANCE. Read from the props: jsdom drops Mantine's `calc(… * var(--mantine-scale))`
    // padding-bottom declaration, so the rendered style cannot show it.
    const pbs = new Set(
      share.footerProps.map((props) => (props as { pb?: unknown }).pb),
    );
    expect([...pbs]).toEqual([64]);
  });

  it("a share 404 inside the shell shows the offer exactly once", () => {
    share.data = { pageTree: [], features: [] };
    renderShare(<Error404 />);
    expect(screen.getByText("404 page not found")).toBeTruthy();
    expectOneOffer();
  });
});

// wiki-v2 #986: the reservation above is arithmetic on Mantine's AppShell.Main rule. jsdom applies no stylesheet, so
// the rule is read as text from the installed @mantine/core: a bump that renames or restructures these declarations
// goes red here, and SHARE_CONTENT_MIN_HEIGHT must be re-derived. Selected by its declarations, not by the hashed
// class, and the `[data-mode='static']` override (min-height: auto, plain padding) is excluded.
describe("Mantine AppShell.Main mechanics the share reservation relies on", () => {
  const appShellCss = readFileSync(
    createRequire(import.meta.url).resolve("@mantine/core/styles/AppShell.css"),
    "utf8",
  );
  type Rule = { selector: string; body: string };
  function rules(css: string): Rule[] {
    const flat = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
    return [...flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selector: m[1].trim(),
      body: m[2].trim(),
    }));
  }
  function declares(body: string, property: string, value: string): boolean {
    return body
      .split(";")
      .map((d) => d.split(":").map((x) => x.trim()))
      .some(([p, ...v]) => p === property && v.join(":") === value);
  }

  it("Main is one viewport tall, padded by the header offset plus the shell padding on top", () => {
    const main = rules(appShellCss).filter(
      (r) =>
        !r.selector.includes("data-mode") &&
        declares(r.body, "min-height", "100dvh") &&
        declares(
          r.body,
          "padding-top",
          "calc(var(--app-shell-header-offset, 0rem) + var(--app-shell-padding))",
        ),
    );
    expect(main).toHaveLength(1);
    expect(
      declares(
        main[0].body,
        "padding-bottom",
        "calc(var(--app-shell-footer-offset, 0rem) + var(--app-shell-padding))",
      ),
    ).toBe(true);
  });
});
