// @vitest-environment node
//
// Unit tests for the bundle-budget POLICY (bundle-budget.ts): the initial set, the must-stay-lazy and
// inlined-font rules, the budget and its headroom advisory, on a synthetic bundle (no Vite).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  budgetHeadroomWarnings,
  checkBudget,
  findInlinedFonts,
  findLazyViolations,
  initialSet,
  type BundleLike,
} from "./bundle-budget";
import { asset, chunk } from "./bundle-fixtures";

const syntheticBundle = (): BundleLike => ({
  "assets/index-a.js": chunk({
    fileName: "assets/index-a.js",
    isEntry: true,
    imports: ["assets/vendor-b.js"],
    dynamicImports: ["assets/lazy-c.js"],
    moduleIds: ["/repo/src/main.tsx"],
    viteMetadata: { importedCss: new Set(["assets/index-a.css"]) },
  }),
  "assets/vendor-b.js": chunk({
    fileName: "assets/vendor-b.js",
    imports: ["assets/shared-d.js", "not-in-bundle-external"],
    moduleIds: [
      "/repo/node_modules/.pnpm/react@19/node_modules/react/index.js",
    ],
    viteMetadata: { importedCss: new Set(["assets/vendor-b.css"]) },
  }),
  "assets/shared-d.js": chunk({ fileName: "assets/shared-d.js" }),
  "assets/lazy-c.js": chunk({
    fileName: "assets/lazy-c.js",
    imports: ["assets/lazy-e.js", "assets/shared-d.js"],
    moduleIds: [
      "/repo/node_modules/.pnpm/mermaid@11/node_modules/mermaid/dist/mermaid.core.mjs",
    ],
    viteMetadata: { importedCss: new Set(["assets/lazy-c.css"]) },
  }),
  "assets/lazy-e.js": chunk({ fileName: "assets/lazy-e.js" }),
  "assets/index-a.css": asset("assets/index-a.css"),
  "assets/vendor-b.css": asset("assets/vendor-b.css"),
  "assets/lazy-c.css": asset("assets/lazy-c.css"),
});

describe("initialSet", () => {
  it("is the entry plus the transitive closure of its STATIC imports", () => {
    const set = initialSet(syntheticBundle());
    expect([...set.chunks].sort()).toEqual([
      "assets/index-a.js",
      "assets/shared-d.js",
      "assets/vendor-b.js",
    ]);
  });
  it("excludes chunks reachable only through dynamicImports", () => {
    const set = initialSet(syntheticBundle());
    expect(set.chunks).not.toContain("assets/lazy-c.js");
    expect(set.chunks).not.toContain("assets/lazy-e.js");
  });
  it("counts the CSS of initial chunks and not the CSS of lazy chunks", () => {
    const set = initialSet(syntheticBundle());
    expect([...set.css].sort()).toEqual([
      "assets/index-a.css",
      "assets/vendor-b.css",
    ]);
    expect(set.css).not.toContain("assets/lazy-c.css");
  });
  it("lists the entry first", () => {
    expect(initialSet(syntheticBundle()).chunks[0]).toBe("assets/index-a.js");
  });
});

describe("findLazyViolations", () => {
  const lazy = ["mermaid", "@mermaid-js", "@excalidraw", "katex"];
  it("returns [] when the must-stay-lazy packages live only in lazy chunks", () => {
    const bundle = syntheticBundle();
    expect(findLazyViolations(bundle, initialSet(bundle), lazy)).toEqual([]);
  });
  it("names the offending initial chunk and package", () => {
    const bundle = syntheticBundle();
    const vendor = bundle["assets/vendor-b.js"] as Extract<
      BundleLike[string],
      { type: "chunk" }
    >;
    vendor.moduleIds.push(
      "/repo/node_modules/.pnpm/katex@0.16/node_modules/katex/dist/katex.mjs",
    );
    vendor.moduleIds.push(
      "/repo/node_modules/.pnpm/@mermaid-js+x@1/node_modules/@mermaid-js/x/index.js",
    );
    const v = findLazyViolations(bundle, initialSet(bundle), lazy);
    expect(v).toHaveLength(2);
    expect(v.join("\n")).toContain("assets/vendor-b.js");
    expect(v.join("\n")).toContain("katex");
    expect(v.join("\n")).toContain("@mermaid-js");
  });
  it("matches on the package boundary (mermaid-foo is not mermaid)", () => {
    const bundle = syntheticBundle();
    const vendor = bundle["assets/vendor-b.js"] as Extract<
      BundleLike[string],
      { type: "chunk" }
    >;
    vendor.moduleIds.push(
      "/repo/node_modules/.pnpm/mermaid-foo@1/node_modules/mermaid-foo/index.js",
    );
    expect(findLazyViolations(bundle, initialSet(bundle), lazy)).toEqual([]);
  });
  it("tolerates Windows separators", () => {
    const bundle = syntheticBundle();
    const vendor = bundle["assets/vendor-b.js"] as Extract<
      BundleLike[string],
      { type: "chunk" }
    >;
    vendor.moduleIds.push(
      "C:\\repo\\node_modules\\.pnpm\\katex@0.16\\node_modules\\katex\\dist\\katex.mjs",
    );
    expect(findLazyViolations(bundle, initialSet(bundle), lazy)).toHaveLength(
      1,
    );
  });
  // The grammars are lazy, the hljs core stays eager (lowlight needs it), so the entries name the
  // grammar SUBPATHS rather than the package. ESM resolves `highlight.js/lib/languages/*` to `es/languages/`.
  describe("highlight.js grammar subpaths", () => {
    const hljsLazy = [
      "highlight.js/es/languages",
      "highlight.js/lib/languages",
      "highlightjs-sap-abap",
    ];
    const withModule = (id: string) => {
      const bundle = syntheticBundle();
      const vendor = bundle["assets/vendor-b.js"] as Extract<
        BundleLike[string],
        { type: "chunk" }
      >;
      vendor.moduleIds.push(id);
      return bundle;
    };
    it("flags a grammar module in the initial set", () => {
      const bundle = withModule(
        "/repo/node_modules/.pnpm/highlight.js@11.11.1/node_modules/highlight.js/es/languages/javascript.js",
      );
      const v = findLazyViolations(bundle, initialSet(bundle), hljsLazy);
      expect(v).toHaveLength(1);
      expect(v[0]).toContain('"highlight.js/es/languages"');
    });
    it("does not flag the hljs core", () => {
      const bundle = withModule(
        "/repo/node_modules/.pnpm/highlight.js@11.11.1/node_modules/highlight.js/es/core.js",
      );
      expect(findLazyViolations(bundle, initialSet(bundle), hljsLazy)).toEqual(
        [],
      );
    });
    it("are the entries vite.config.ts actually enforces", () => {
      const config = readFileSync(
        fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
        "utf8",
      );
      for (const entry of hljsLazy) expect(config).toContain(`"${entry}",`);
    });
  });
});

describe("checkBudget", () => {
  const budget = { initialJsBrotli: 700_000, initialCssBrotli: 80_000 };
  it("passes at exactly the budget", () => {
    expect(
      checkBudget(
        { initialJsBrotli: 700_000, initialCssBrotli: 80_000 },
        budget,
      ),
    ).toEqual([]);
  });
  it("fails one byte over the JS budget", () => {
    const msgs = checkBudget(
      { initialJsBrotli: 700_001, initialCssBrotli: 0 },
      budget,
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatch(/JS/);
  });
  it("fails one byte over the CSS budget", () => {
    const msgs = checkBudget(
      { initialJsBrotli: 0, initialCssBrotli: 80_001 },
      budget,
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatch(/CSS/);
  });
});

describe("budgetHeadroomWarnings", () => {
  const budget = { initialJsBrotli: 100_000, initialCssBrotli: 10_000 };
  it("is silent at or under 98% of either budget", () => {
    expect(
      budgetHeadroomWarnings(
        { initialJsBrotli: 98_000, initialCssBrotli: 9_800 },
        budget,
      ),
    ).toEqual([]);
  });
  it("warns just above 98% of the JS budget, naming the remaining bytes", () => {
    const msgs = budgetHeadroomWarnings(
      { initialJsBrotli: 98_001, initialCssBrotli: 0 },
      budget,
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatch(
      /^initial JS 98,001 brotli is 98\.0% of the budget of 100,000 \(1,999 left\)$/,
    );
  });
  it("warns at exactly the CSS budget (still within it)", () => {
    const msgs = budgetHeadroomWarnings(
      { initialJsBrotli: 0, initialCssBrotli: 10_000 },
      budget,
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatch(/^initial CSS /);
  });
  it("leaves over-budget totals to checkBudget", () => {
    expect(
      budgetHeadroomWarnings(
        { initialJsBrotli: 100_001, initialCssBrotli: 10_001 },
        budget,
      ),
    ).toEqual([]);
  });
  it("honours a custom ratio", () => {
    expect(
      budgetHeadroomWarnings(
        { initialJsBrotli: 90_001, initialCssBrotli: 0 },
        budget,
        0.9,
      ),
    ).toHaveLength(1);
  });
});

// The vite.config `assetsInlineLimit` rule keeps webfonts out of the CSS as base64. KaTeX's Size3 woff2
// (about 3.6 KB, under Vite's 4 KiB default) is the case that would inline without it.
describe("findInlinedFonts", () => {
  const woff2 = "url(data:font/woff2;base64,d09GMgABAAAAAA) format('woff2')";
  it("flags a CSS asset with a base64 woff/woff2 font, lazy or initial", () => {
    const bundle: BundleLike = {
      "assets/katex-a.css": asset(
        "assets/katex-a.css",
        `@font-face{src:${woff2}}`,
      ),
      "assets/index-b.css": {
        type: "asset",
        fileName: "assets/index-b.css",
        source: new TextEncoder().encode(
          "@font-face{src:url(data:font/woff;base64,AAAA)}",
        ),
      },
    };
    const found = findInlinedFonts(bundle);
    expect(found).toHaveLength(2);
    expect(found[0]).toMatch(/^assets\/katex-a\.css: .*data:font\/woff2/);
    expect(found[1]).toMatch(/^assets\/index-b\.css: .*data:font\/woff/);
  });
  it("passes fonts referenced as files, other data URIs, and non-CSS outputs", () => {
    const bundle: BundleLike = {
      "assets/index-a.css": asset(
        "assets/index-a.css",
        "@font-face{src:url(/assets/KaTeX_Size3-Regular-abc.woff2)}.i{background:url(data:image/svg+xml;base64,AA)}",
      ),
      "assets/index-a.js": chunk({
        fileName: "assets/index-a.js",
        code: `"${woff2}"`,
      }),
      "assets/x.svg": asset("assets/x.svg", woff2),
    };
    expect(findInlinedFonts(bundle)).toEqual([]);
  });
});
