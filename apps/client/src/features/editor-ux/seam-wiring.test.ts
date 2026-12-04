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
