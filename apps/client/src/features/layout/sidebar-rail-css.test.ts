import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_THEME } from "@mantine/core";
import { describe, expect, it } from "vitest";
import { theme } from "@/theme";

/**
 * wiki-v2 #125: the collapsed icon rail's rules live once, in sidebar-rail.module.css, and the three sidebar modules
 * `composes` its classes onto their own. jsdom applies no stylesheet, so this reads the CSS as text; the computed
 * result (rail and expanded, light and dark) is measured in a browser.
 */
const SRC = resolve(__dirname, "../..");
const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const SHARED = "features/layout/sidebar-rail.module.css";
const rail = stripComments(read(SHARED));

// local class -> the shared class it composes, per sidebar module.
const CONSUMERS: Record<string, Record<string, string>> = {
  "components/layouts/global/global-sidebar.module.css": {
    navbar: "navbar",
    link: "item",
    linkIcon: "itemIcon",
    railHidden: "railHidden",
  },
  "components/settings/settings.module.css": {
    navbar: "navbar",
    link: "item",
    linkIcon: "itemIcon",
    railHidden: "railHidden",
    title: "railHidden",
    linkHeader: "railHidden",
    text: "railHidden",
  },
  "features/space/components/sidebar/space-sidebar.module.css": {
    navbar: "navbar",
    menu: "item",
    menuItemIcon: "itemIcon",
    railHidden: "railHidden",
  },
};

/** `.local { composes: shared from "…sidebar-rail.module.css"; … }` pairs, top-level rules only. */
function compositions(css: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of stripComments(css).matchAll(
    /^\.([\w-]+)\s*\{[^{}]*?composes:\s*([\w-]+)\s+from\s+"([^"]+)"/gm,
  )) {
    if (m[3].endsWith("/features/layout/sidebar-rail.module.css")) {
      out[m[1]] = m[2];
    }
  }
  return out;
}

describe("sidebar-rail.module.css: one home for the collapsed rail (#125)", () => {
  it("is plain CSS: a composed file is inlined without the project's PostCSS plugins", () => {
    expect(rail).not.toMatch(/\$mantine-/);
    expect(rail).not.toMatch(/(^|[^\w-])rem\(/);
    expect(rail).toContain("@media (min-width: 48em)");
  });

  it("48em is the sm breakpoint the sidebars' own rail rules and the AppShell navbar use", () => {
    expect(DEFAULT_THEME.breakpoints.sm).toBe("48em");
    expect(theme.breakpoints?.sm ?? DEFAULT_THEME.breakpoints.sm).toBe("48em");
  });

  it("holds the shared rail rules", () => {
    for (const selector of [
      ".navbar[data-collapsed] {",
      ".navbar[data-collapsed] .item {",
      ".navbar[data-collapsed] .itemIcon {",
      ".navbar[data-collapsed] .item span {",
      ".navbar[data-collapsed] .railHidden {",
    ]) {
      expect(rail).toContain(selector);
    }
  });

  it.each(Object.entries(CONSUMERS))(
    "%s composes the rail classes and keeps no copy of them",
    (path, expected) => {
      const css = read(path);
      expect(compositions(css)).toEqual(expected);
      // The shared rules are not repeated here: no sr-only label block, no centred-icon block.
      expect(stripComments(css)).not.toContain("clip: rect(0, 0, 0, 0)");
      expect(stripComments(css)).not.toContain("translate(-50%, -50%)");
    },
  );
});
