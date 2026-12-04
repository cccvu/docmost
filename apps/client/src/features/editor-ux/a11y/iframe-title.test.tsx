// #144: every frame the editor renders has an accessible name (WCAG 4.1.2; axe `frame-title`). The PDF and embed
// node views are rendered with minimal node-view props (no editor); i18next is initialised for real so the embed
// title is shown to carry the provider's name, not the raw key. A source scan keeps any other `<iframe` (e.g. one
// arriving in an upstream merge) from landing without a title.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import type { NodeViewProps } from "@tiptap/react";
import type { ReactElement } from "react";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import PdfView from "@/features/editor/components/pdf/pdf-view";
import EmbedView from "@/features/editor/components/embed/embed-view";

beforeAll(async () => {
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
  await i18n.use(initReactI18next).init({
    lng: "en",
    resources: { en: { translation: {} } },
    interpolation: { escapeValue: false },
  });
});

const props = (attrs: Record<string, unknown>) =>
  ({
    node: { attrs, nodeSize: 1 },
    editor: { isEditable: false, state: { selection: {} }, commands: {} },
    getPos: () => 0,
    updateAttributes: vi.fn(),
    deleteNode: vi.fn(),
    selected: false,
  }) as unknown as NodeViewProps;

const frame = (ui: ReactElement) => {
  const { container } = render(<MantineProvider>{ui}</MantineProvider>);
  const iframe = container.querySelector("iframe");
  expect(iframe).not.toBeNull();
  return iframe!;
};

const PDF_SRC = "/api/files/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b/deck.pdf";

describe("frame titles (#144)", () => {
  it("the PDF frame is named by the file's name", () => {
    expect(
      frame(
        <PdfView {...props({ src: PDF_SRC, name: "deck.pdf" })} />,
      ).getAttribute("title"),
    ).toBe("deck.pdf");
  });

  it("an unnamed PDF frame still has a name", () => {
    expect(
      frame(<PdfView {...props({ src: PDF_SRC })} />).getAttribute("title"),
    ).toBe("PDF");
  });

  it("the embed frame is named by its provider", () => {
    const iframe = frame(
      <EmbedView
        {...props({
          src: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
          provider: "youtube",
        })}
      />,
    );
    expect(iframe.getAttribute("title")).toBe("Embed YouTube");
  });

  it("an embed stored with no provider still renders its frame (the title must not throw)", () => {
    const iframe = frame(
      <EmbedView {...props({ src: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", provider: null })} />,
    );
    expect(iframe.getAttribute("title")).toMatch(/^Embed/);
  });
});

describe("every <iframe> in the client source has a title (#144)", () => {
  const SRC = join(__dirname, "../../..");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
    });

  const iframes = files(SRC).flatMap((file) => {
    const source = readFileSync(file, "utf8");
    // The opening tag, up to its first `>` outside a `{…}` expression (JSX attributes may hold arrow functions).
    return [...source.matchAll(/<iframe\b/g)].map((m) => {
      let depth = 0;
      let i = m.index! + "<iframe".length;
      for (; i < source.length; i++) {
        const c = source[i];
        if (c === "{") depth++;
        else if (c === "}") depth--;
        else if (c === ">" && depth === 0) break;
      }
      return { file: relative(SRC, file), tag: source.slice(m.index!, i + 1) };
    });
  });

  it("is not vacuous: finds the PDF and embed frames", () => {
    expect(iframes.map((f) => f.file)).toEqual(
      expect.arrayContaining([
        "features/editor/components/pdf/pdf-view.tsx",
        "features/editor/components/embed/embed-view.tsx",
      ]),
    );
  });

  it("each has a title attribute", () => {
    expect(
      iframes.filter((f) => !/\stitle=/.test(f.tag)).map((f) => f.file),
    ).toEqual([]);
  });
});
