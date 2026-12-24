// The home link is named by what its lockup shows, then by its destination. The suffix depends on the lockup: after
// artwork (named by the institution) it adds ", <app> home"; after the text fallback (the app name itself) it only
// adds " home", so the name never repeats the app name after a stray comma.
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { Brand } from "./brand-logo";
import { homeLinkSuffix } from "./brand-home-link";
import { NEUTRAL_BRAND, setBrandConfigForTest, type BrandConfig } from "./brand-config";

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
});

afterEach(() => {
  cleanup();
  setBrandConfigForTest(NEUTRAL_BRAND);
});

const BRANDED: BrandConfig = {
  name: "Example Wiki",
  institutionName: "Example University",
  collegeName: "Example College",
  assets: { icon: "/brand/icon.png", wordmarkSvg: "/brand/wordmark.svg" },
  wordmarkSvg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
};

/** Renders a home link holding the header's lockup and its suffix, and returns it found by its exact name. */
function homeLinkNamed(name: string): HTMLElement {
  render(
    <MantineProvider env="test">
      <a href="/home">
        <Brand variant="lockup" height={38} />
        <Brand.HomeLinkSuffix />
      </a>
    </MantineProvider>,
  );
  return screen.getByRole("link", { name });
}

describe("homeLinkSuffix", () => {
  it("after artwork: a comma, the app name and the destination", () => {
    expect(homeLinkSuffix(BRANDED)).toBe(", Example Wiki home");
  });

  it("after the text fallback: only the destination", () => {
    expect(homeLinkSuffix(NEUTRAL_BRAND)).toBe(" home");
    expect(homeLinkSuffix({ ...BRANDED, wordmarkSvg: undefined })).toBe(" home");
    expect(homeLinkSuffix({ ...BRANDED, assets: {} })).toBe(" home");
  });
});

describe("the home link's accessible name", () => {
  it("no brand bundle: exactly \"Wiki home\"", () => {
    expect(homeLinkNamed("Wiki home")).toBeTruthy();
  });

  it("a brand bundle: the lockup's own name, then the app name and the destination", () => {
    setBrandConfigForTest(BRANDED);
    // The lockup is a block box, so the name computation puts a space before the suffix's comma.
    expect(homeLinkNamed("Example University Example College , Example Wiki home")).toBeTruthy();
  });
});
