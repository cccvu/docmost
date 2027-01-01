import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router-dom";

/**
 * The landing page renders the real PublicFooter through PublicShell's footer slot. The `contentinfo`
 * landmark must come from that footer and sit OUTSIDE <main>, where a nested <footer> would lose its role.
 * Only data hooks, the brand and chrome that needs providers are stubbed.
 */

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock("react-helmet-async", () => ({ Helmet: () => null }));
vi.mock("@/features/workspace/queries/workspace-query.ts", () => ({
  useWorkspacePublicDataQuery: () => ({ data: { name: "Example Workspace" } }),
}));
vi.mock("@/features/public/queries/public-query.ts", () => ({
  usePublicContentQuery: () => ({
    isLoading: false,
    isError: false,
    data: { items: [], meta: {} },
  }),
}));
vi.mock("@/features/brand/brand-hooks.ts", () => ({
  useBrandConfig: () => ({ name: "Wiki", institutionName: "" }),
}));
vi.mock("@/features/auth-native/lib/auth-mode.ts", () => ({
  isNativeAuthEnabled: () => false,
}));
vi.mock("@/lib/config.ts", () => ({ getAppName: () => "Wiki" }));
vi.mock("@/components/theme-toggle.tsx", () => ({ ThemeToggle: () => null }));
vi.mock("@/features/brand/brand-logo.tsx", () => ({ Brand: () => null }));
vi.mock("@/features/public/components/public-auth-buttons.tsx", () => ({
  PublicAuthButtons: () => null,
}));
vi.mock("@/features/announcements/use-announcement.ts", () => ({
  useAnnouncement: () => ({ visible: false }),
  shellHeaderHeight: () => 60,
}));
vi.mock("@/features/announcements/announcement-banner.tsx", () => ({
  AnnouncementBanner: () => null,
}));

import PublicHome from "./public-home";

beforeAll(() => {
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
  vi.useRealTimers();
});

function renderHome() {
  return render(
    <MantineProvider>
      <MemoryRouter>
        <PublicHome />
      </MemoryRouter>
    </MantineProvider>,
  );
}

describe("PublicHome — landmarks", () => {
  it("exposes the real PublicFooter as the page's `contentinfo`, outside <main>", () => {
    // The footer prints the current year: pin it, or the run can straddle a new year.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
    renderHome();
    const footer = screen.getByRole("contentinfo");
    expect(footer.tagName).toBe("FOOTER");
    // Content only the real PublicFooter renders (the brand name line and its links).
    expect(footer.textContent).toContain("© 2026 Wiki");
    expect(within(footer).getByRole("link", { name: "Log in" })).toBeTruthy();

    const main = screen.getByRole("main");
    expect(main.contains(footer)).toBe(false);
    // The page content is inside <main>; there is exactly one contentinfo.
    expect(within(main).getByRole("heading", { level: 1 }).textContent).toBe("Example Workspace");
    expect(within(main).queryByRole("contentinfo")).toBeNull();
    expect(screen.getAllByRole("contentinfo")).toHaveLength(1);
  });

  it("the hero's in-page link has a focusable #browse target inside <main>", () => {
    const { container } = renderHome();
    const cta = screen.getByRole("link", { name: "Browse public content" });
    expect(cta.getAttribute("href")).toBe("#browse");
    const target = container.querySelector("#browse") as HTMLElement;
    expect(target.getAttribute("tabindex")).toBe("-1");
    expect(screen.getByRole("main").contains(target)).toBe(true);
  });
});
