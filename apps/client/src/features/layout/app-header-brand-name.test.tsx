// wiki-v2 #93: the authed header's home link is named by what it shows (WCAG 2.5.3 Label in Name). An aria-label of
// "<app> home" would override the lockup's own name ("<institution> <college>"), which contains none of the visible
// text. The link takes its name from its content plus a visually hidden suffix that names the destination.
//
// The header shows the icon below the md breakpoint and the lockup from md up (Mantine's hiddenFrom/visibleFrom, CSS
// display:none). jsdom applies no stylesheet, so each breakpoint is checked by removing the other box, as display:none
// removes it from the accessible name.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router-dom";

const brand = vi.hoisted(() => ({
  config: {
    name: "Test Wiki",
    institutionName: "Example University",
    collegeName: "College of Examples",
    wordmarkSvg: "<svg></svg>",
    assets: { icon: "/brand/icon.svg" },
  } as Record<string, unknown>,
}));

vi.mock("@/features/brand/brand-hooks", () => ({
  useBrandConfig: () => brand.config,
}));
vi.mock("@/lib/config.ts", () => ({
  getAppName: () => "Test Wiki",
  isCloud: () => false,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock("@/components/layouts/global/top-menu.tsx", () => ({
  default: () => null,
}));
vi.mock("@/ee/hooks/use-trial.tsx", () => ({
  default: () => ({ isTrial: false, trialDaysLeft: 0 }),
}));
vi.mock("@/features/search/components/search-control.tsx", () => ({
  SearchControl: () => null,
  SearchMobileControl: () => null,
}));
vi.mock("@/features/notification/components/notification-popover.tsx", () => ({
  NotificationPopover: () => null,
}));
vi.mock("@/features/feature-availability/feature-gate", () => ({
  useAiChatAvailable: () => false,
}));
vi.mock("@/features/admin-entry/admin-entry-link.tsx", () => ({
  AdminEntryLink: () => null,
}));
vi.mock("@/hooks/use-toggle-aside.tsx", () => ({ default: () => () => {} }));

import { AppHeader } from "@/components/layouts/global/app-header";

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

afterEach(cleanup);

function homeLink(): HTMLElement {
  render(
    <MantineProvider env="test">
      <MemoryRouter>
        <AppHeader />
      </MemoryRouter>
    </MantineProvider>,
  );
  const link = document.querySelector<HTMLElement>('a[href="/home"]');
  expect(link).not.toBeNull();
  return link as HTMLElement;
}

/** The link as the browser exposes it at one breakpoint: the other breakpoint's box is display:none. */
function at(link: HTMLElement, breakpoint: "narrow" | "wide"): HTMLElement {
  const hidden =
    breakpoint === "wide"
      ? ".mantine-hidden-from-md"
      : ".mantine-visible-from-md";
  link.querySelectorAll(hidden).forEach((el) => el.remove());
  return link;
}

// testing-library's role query computes the accessible name (dom-accessibility-api).
// The lockup and the suffix are block boxes, so the computation puts a space between them (before the comma).
function expectNamed(link: HTMLElement, name: string | RegExp) {
  expect(screen.getByRole("link", { name })).toBe(link);
}

describe("AppHeader home link — label in name (#93)", () => {
  it("has no aria-label overriding its content", () => {
    expect(homeLink().hasAttribute("aria-label")).toBe(false);
  });

  it("wide (lockup): the name starts with the visible lockup text and names the destination", () => {
    const link = at(homeLink(), "wide");
    expectNamed(
      link,
      /^Example University College of Examples ?, Test Wiki home$/,
    );
  });

  it("narrow (decorative icon only): the name is the destination", () => {
    const link = at(homeLink(), "narrow");
    expectNamed(link, "Test Wiki home");
  });

  it("no brand bundle: the lockup falls back to the app name, and the name still starts with it", () => {
    brand.config = { name: "Test Wiki", assets: {} };
    const link = at(homeLink(), "wide");
    expectNamed(link, /^Test Wiki ?, Test Wiki home$/);
  });
});
