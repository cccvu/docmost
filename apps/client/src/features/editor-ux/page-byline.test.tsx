import { describe, it, expect, beforeAll, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";

// The byline lives in an upstream-authored component (full-editor.tsx). We keep
// it there (modify-upstream-minimally) and test the exported PageByline in
// isolation, mocking full-editor's heavy editor siblings so importing the module
// stays cheap and side-effect-free in jsdom.
vi.mock("@/features/editor/title-editor", () => ({ TitleEditor: () => null }));
vi.mock("@/features/editor/page-editor", () => ({ default: () => null }));
vi.mock("@/features/editor/components/fixed-toolbar/fixed-toolbar", () => ({
  FixedToolbar: () => null,
}));
vi.mock("@/features/page/trash/components/deleted-page-banner.tsx", () => ({
  DeletedPageBanner: () => null,
}));
vi.mock("@/features/editor/components/empty-page/empty-page-get-started", () => ({
  EmptyPageGetStarted: () => null,
}));
// EE badge + the aside-toggle hook (jotai) aren't under test here.
vi.mock("@/ee/page-verification", () => ({ PageVerificationBadge: () => null }));
vi.mock("@/hooks/use-toggle-aside.tsx", () => ({
  useAsideTriggerProps: () => ({
    onClick: () => {},
    "aria-expanded": false,
    "aria-controls": "aside-panel",
  }),
}));
// Real i18n isn't loaded in unit tests; interpolate {{name}} so assertions see
// the composed byline text exactly as a user would.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      key.replace(/{{(\w+)}}/g, (_m, p1) => String(opts?.[p1] ?? "")),
  }),
}));

import { PageByline, type PageBylineData } from "@/features/editor/full-editor";

// Mantine's Popover needs matchMedia + ResizeObserver in jsdom.
beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
  if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver =
      ResizeObserverStub;
    (window as unknown as { ResizeObserver?: unknown }).ResizeObserver =
      ResizeObserverStub;
  }
});

const creator = { id: "u-creator", name: "Bob Creator", avatarUrl: "" };
const editor = { id: "u-editor", name: "Alice Editor", avatarUrl: "" };
// 2026-09-17T20:48:00Z → 15:48 America/Chicago (CDT).
const UPDATED_AT = new Date("2026-09-17T20:48:00Z");
const CREATED_EARLIER = new Date("2026-09-01T14:00:00Z");

// env="test": no Popover transitions or portal timing, so an opened dropdown is in the DOM at once.
function renderByline(props: Parameters<typeof PageByline>[0]) {
  return render(
    <MantineProvider env="test">
      <PageByline {...props} />
    </MantineProvider>,
  );
}

describe("PageByline", () => {
  it("names the LAST EDITOR (not the creator) plus when", () => {
    renderByline({ creator, lastUpdatedBy: editor, updatedAt: UPDATED_AT });
    // The byline reports the last editor + an absolute Central-Time stamp.
    expect(
      screen.getByText(/Updated by Alice Editor · .*3:48.*PM.*CDT/),
    ).toBeTruthy();
    // The creator is NOT the byline subject.
    expect(screen.queryByText(/Updated by Bob Creator/)).toBeNull();
  });

  it("exposes the timestamp in the trigger's accessible name (WCAG 2.5.3)", () => {
    renderByline({ creator, lastUpdatedBy: editor, updatedAt: UPDATED_AT });
    const trigger = screen.getByRole("button", {
      name: /Updated by Alice Editor · .*3:48.*PM.*CDT/,
    });
    expect(trigger).toBeTruthy();
  });

  it("falls back to the creator when the page was never edited", () => {
    renderByline({ creator, lastUpdatedBy: undefined, updatedAt: UPDATED_AT });
    expect(screen.getByText(/Updated by Bob Creator/)).toBeTruthy();
  });

  it("omits the ' · when' separator when updatedAt is absent", () => {
    renderByline({ creator, lastUpdatedBy: editor, updatedAt: undefined });
    expect(screen.getByText("Updated by Alice Editor")).toBeTruthy();
    expect(screen.queryByText(/·/)).toBeNull();
  });

  it("renders no byline trigger when neither creator nor last editor exist", () => {
    renderByline({
      creator: undefined,
      lastUpdatedBy: undefined,
      updatedAt: UPDATED_AT,
    });
    expect(screen.queryByText(/Updated by/)).toBeNull();
  });

  // wiki-v2 #474: the page row arrives as JSON, so the timestamps are ISO strings at runtime.
  it("accepts updatedAt as the ISO string the API sends", () => {
    renderByline({
      creator,
      lastUpdatedBy: editor,
      updatedAt: UPDATED_AT.toISOString(),
    });
    expect(
      screen.getByText(/Updated by Alice Editor · .*3:48.*PM.*CDT/),
    ).toBeTruthy();
  });
});

// wiki-v2 #474: a page nobody has changed since it was created says so. Every create path stamps the creator as last
// updater and leaves updated_at == created_at (both default to now() in the insert); any later write moves updated_at.
describe("PageByline — never-edited wording (#474)", () => {
  it("createdAt equal to updatedAt (Date vs ISO string): 'Created by {creator} · when'", () => {
    renderByline({
      creator,
      lastUpdatedBy: creator,
      createdAt: UPDATED_AT.toISOString(),
      updatedAt: UPDATED_AT,
    });
    expect(
      screen.getByRole("button", {
        name: /^Created by Bob Creator · .*3:48.*PM.*CDT$/,
      }),
    ).toBeTruthy();
    expect(screen.queryByText(/Updated by/)).toBeNull();
  });

  it("updatedAt after createdAt: 'Updated by {editor} · when'", () => {
    renderByline({
      creator,
      lastUpdatedBy: editor,
      createdAt: CREATED_EARLIER,
      updatedAt: UPDATED_AT,
    });
    expect(
      screen.getByRole("button", {
        name: /^Updated by Alice Editor · .*3:48.*PM.*CDT$/,
      }),
    ).toBeTruthy();
    expect(screen.queryByText(/Created by/)).toBeNull();
  });

  it("the creator edited it later: still 'Updated by'", () => {
    renderByline({
      creator,
      lastUpdatedBy: creator,
      createdAt: CREATED_EARLIER,
      updatedAt: UPDATED_AT,
    });
    expect(screen.getByText(/^Updated by Bob Creator · /)).toBeTruthy();
  });

  it("no createdAt (an older cached row): 'Updated by', as before", () => {
    renderByline({ creator, lastUpdatedBy: creator, updatedAt: UPDATED_AT });
    expect(screen.getByText(/^Updated by Bob Creator · /)).toBeTruthy();
  });
});

// wiki-v2 #474: the popover's contents. Opened by the byline trigger; queried inside the dropdown only.
describe("PageByline — popover dropdown (#474)", () => {
  const carol = { id: "u-carol", name: "Carol", avatarUrl: "" };

  function openDropdown(props: PageBylineData) {
    renderByline(props);
    fireEvent.click(screen.getByRole("button", { name: /Updated by/ }));
    return within(screen.getByRole("dialog"));
  }

  it("names the last editor once, the Owner once, and other contributors without repeats", () => {
    const dropdown = openDropdown({
      creator,
      lastUpdatedBy: editor,
      updatedAt: UPDATED_AT,
      contributors: [creator, editor, carol],
    });

    expect(dropdown.getAllByText("Alice Editor")).toHaveLength(1);
    expect(dropdown.getByText(/^Last updated · .*3:48.*PM.*CDT$/)).toBeTruthy();
    expect(dropdown.getAllByText("Bob Creator")).toHaveLength(1);
    expect(dropdown.getByText("Owner")).toBeTruthy();
    expect(dropdown.getByText("Contributors")).toBeTruthy();
    expect(dropdown.getAllByText("Carol")).toHaveLength(1);
  });

  it("the creator is the last editor: no Owner row, named once", () => {
    const dropdown = openDropdown({
      creator,
      lastUpdatedBy: creator,
      updatedAt: UPDATED_AT,
      contributors: [creator, carol],
    });

    expect(dropdown.queryByText("Owner")).toBeNull();
    expect(dropdown.getAllByText("Bob Creator")).toHaveLength(1);
    expect(dropdown.getAllByText("Carol")).toHaveLength(1);
  });
});

describe("PageByline — narrow screens (#474)", () => {
  // Measured live at 375 and 320 px: with the default wrap the 22 px avatar sat alone above the text. The label
  // wraps inside its own box instead; it is never truncated (the timestamp is part of the accessible name).
  it("keeps the avatar on the text's line (the trigger's group does not wrap)", () => {
    renderByline({ creator, lastUpdatedBy: editor, updatedAt: UPDATED_AT });
    const trigger = screen.getByRole("button", {
      name: /Updated by Alice Editor/,
    });
    const group = trigger.firstElementChild as HTMLElement;
    expect(group.style.getPropertyValue("--group-wrap")).toBe("nowrap");
  });
});
