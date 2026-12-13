// Wiring pins for documented upstream seams whose logic is tested elsewhere but whose call site is one line in
// an upstream-owned file. An upstream merge that takes "theirs" drops such a line silently; these go red instead.
// Regexes are whitespace-tolerant on purpose: a reformat must not trip them, a removed call must.
//
// The mainExtensions barrel imports src/main.tsx (which mounts the app on #root) through the page queries; stub it
// so the barrel evaluates under jsdom without mounting anything (as collab-schema-parity.test.ts does).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/main.tsx", () => ({ queryClient: {} }));

import { mainExtensions } from "@/features/editor/extensions/extensions";
import { lowlight } from "@/features/editor-ux/code-highlight/lowlight";
import { getSchema } from "@tiptap/core";
import i18n from "@/i18n.ts";

const SRC = join(__dirname, "../..");
const read = (fromSrc: string): string =>
  readFileSync(join(SRC, fromSrc), "utf8");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)
      ? [path]
      : [];
  });
}

describe("code highlighting wiring (#407, #715)", () => {
  // The code-block view's language picker reads the fork's lowlight store, not extension.options.lowlight
  // (seam §186). That is the same registry only while the one CustomCodeBlock configuration is the one in
  // mainExtensions and is handed that store.
  it("mainExtensions' code block uses the fork's lowlight store, and the grammar loader is registered", () => {
    const codeBlock = mainExtensions.find((e) => e.name === "codeBlock");
    expect(codeBlock).toBeDefined();
    // Tiptap's configure() deep-merges options, so the object is a copy; its functions are the store's own
    // closures over the one registry, so they must be the same functions.
    const configured = (codeBlock!.options as { lowlight: typeof lowlight })
      .lowlight;
    expect(configured.listLanguages).toBe(lowlight.listLanguages);
    expect(configured.highlight).toBe(lowlight.highlight);
    expect(configured.register).toBe(lowlight.register);
    expect(
      mainExtensions.some((e) => e.name === "cccCodeHighlightLoader"),
    ).toBe(true);
  });

  it("CustomCodeBlock is configured, and CodeBlockView imported, only in extensions.ts", () => {
    const files = sourceFiles(SRC).map((f) => relative(SRC, f));
    const configuring = files.filter((f) =>
      /CustomCodeBlock\s*\.\s*(configure|extend)\s*\(/.test(read(f)),
    );
    const importingView = files.filter((f) =>
      /code-block\/code-block-view(\.tsx)?["']/.test(read(f)),
    );
    expect(configuring).toEqual(["features/editor/extensions/extensions.ts"]);
    expect(importingView).toEqual(["features/editor/extensions/extensions.ts"]);
  });

  it("main.tsx builds the app query client and starts the idle grammar prefetch", () => {
    const main = read("main.tsx");
    expect(main).toMatch(/queryClient\s*=\s*createAppQueryClient\(\s*\)/);
    expect(main).toMatch(/\n\s*prefetchCodeGrammarsWhenIdle\(\s*\)\s*;/);
  });
});

describe("request error text call sites (#384, #715)", () => {
  it.each([
    "pages/favorites/favorites-page.tsx",
    "features/home/components/favorites-pages.tsx",
    "features/home/components/created-by-me.tsx",
    "components/common/recent-changes.tsx",
  ])("%s imports and renders RequestErrorText", (file) => {
    const source = read(file);
    expect(source).toMatch(
      /import\s*\{\s*RequestErrorText\s*\}\s*from\s*["']@\/features\/request-errors\/request-error-text(\.tsx)?["']/,
    );
    expect(source).toMatch(/<RequestErrorText\s+error=\{error\}/);
  });
});

// #756: the #145 call sites. NodeSelector's label (seam §203) is rendered for real in
// toolbar/node-selector-label.test.tsx, so it is not pinned here.
describe("#145 seam call sites (#756)", () => {
  it("main.tsx starts the new-version watcher (seam §120)", () => {
    expect(read("main.tsx")).toMatch(/\n\s*startNewVersionWatcher\(\s*\)\s*;/);
  });

  it("page-editor.tsx routes Mod-K through modKOpensLinkPanel: link panel, else search", () => {
    expect(read("features/editor/page-editor.tsx")).toMatch(
      /event\.code\s*===\s*["']KeyK["'][\s\S]{0,400}?if\s*\(\s*modKOpensLinkPanel\(\s*view\.state\s*,\s*view\.editable\s*\)\s*\)\s*setShowLinkMenu\(\s*true\s*\)\s*;?\s*else\s+searchSpotlight\.open\(\s*\)/,
    );
  });

  it("block-type-group.tsx labels H4–H6 from getActiveHeadingLevel", () => {
    const source = read(
      "features/editor/components/fixed-toolbar/groups/block-type-group.tsx",
    );
    expect(source).toMatch(
      /headingLevel:\s*getActiveHeadingLevel\(\s*ctx\.editor\s*\)/,
    );
    expect(source).toMatch(
      /else\s+if\s*\(\s*state\.headingLevel\s*\)\s*label\s*=\s*t\(\s*["']Heading \{\{level\}\}["']\s*,\s*\{\s*level:\s*state\.headingLevel\s*\}\s*\)/,
    );
  });

  it("bubble-menu.tsx exposes each mark button's state through aria-pressed", () => {
    expect(
      read("features/editor/components/bubble-menu/bubble-menu.tsx"),
    ).toMatch(/aria-pressed=\{\s*!!item\.isActive\(\s*\)\s*\}/);
  });
});

// Seam §292: the paragraph placeholder resolves `pos` only inside the document. A position past the end (or before
// the start) must fall back to the default label, never throw from `doc.resolve` (#1002).
describe("Placeholder bounds guard (seam §292, #1002)", () => {
  it("a paragraph position outside the document gets the default label, inside it the parent's, and nothing throws", () => {
    const placeholder = mainExtensions.find((e) => e.name === "placeholder");
    expect(placeholder).toBeDefined();
    const label = (
      placeholder!.options as {
        placeholder: (props: unknown) => string | undefined;
      }
    ).placeholder;
    const schema = getSchema(mainExtensions);
    const paragraph = schema.nodes.paragraph.create();
    const quoted = schema.nodes.paragraph.create();
    // [paragraph 0..2][blockquote 2..6 [paragraph 3..5]]: size 6
    const doc = schema.nodes.doc.create(null, [
      paragraph,
      schema.nodes.blockquote.create(null, [quoted]),
    ]);
    const at = (pos: number, node = paragraph) =>
      label({ editor: { state: { doc } }, node, pos });
    const fallback = i18n.t('Write anything. Enter "/" for commands');
    const size = doc.content.size;
    expect(size).toBe(6);
    expect(at(0)).toBe(fallback); // inside: the parent is the doc
    // inside, resolved: the quoted paragraph's parent picks the short label (red if the bounds check never passes)
    expect(at(3, quoted)).toBe(i18n.t("Write..."));
    expect(at(size)).toBe(fallback); // the last valid position (the doc's end) resolves, to the doc
    expect(at(size + 1)).toBe(fallback); // the first one past it does not resolve
    expect(at(size + 4)).toBe(fallback);
    expect(at(-1)).toBe(fallback);
  });
});

// CCC #1080: link-view.tsx's "Copy link" builds its URL through copyLinkUrl (seam §348), so a same-page #anchor
// copies this page's URL; upstream's expression copied the site root with the anchor.
describe("#1080 copy-link call site", () => {
  it("link-view.tsx copies through copyLinkUrl with the location read at call time", () => {
    const source = read("features/editor/components/link/link-view.tsx");
    expect(source).toMatch(
      /sanitizeUrl\(\s*copyLinkUrl\(\s*href\s*,\s*isInternal\s*,\s*window\.location\s*\)\s*,?\s*\)/,
    );
    expect(source).not.toMatch(
      /isInternal\s*\?\s*`\$\{window\.location\.origin\}\$\{href\}`/,
    );
  });
});

// CCC #1087: range / select-all feedback on media and embed blocks is one mainExtensions entry (seam §59).
describe("#1087 range-selected blocks registration", () => {
  it("mainExtensions registers cccRangeSelectedBlocks exactly once", () => {
    expect(
      mainExtensions.filter((e) => e.name === "cccRangeSelectedBlocks"),
    ).toHaveLength(1);
  });
});
