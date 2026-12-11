import { afterEach, describe, expect, it, vi } from "vitest";
import { CELL_SPAN_LIMITS } from "@docmost/editor-ext";
import { normalizeTableColumnWidths } from "@/features/editor/extensions/markdown-clipboard";
import { pasteTableShape, spanOf } from "./paste-table-bounds";

/**
 * CCC (wiki-v2 #1093): the paste bounds read spans through editor-ext's `parseCellSpan` and its limit, and the paste
 * pre-pass reads each table's `<colgroup>` and first row once. The bounds' behaviour through the pre-pass is pinned by
 * markdown-paste-table-bounds.test.ts (T1–T8).
 */
const body = (html: string): HTMLElement =>
  new window.DOMParser().parseFromString(`<body>${html}</body>`, "text/html")
    .body;
const cell = (colspan: string | null): Element => {
  const td = document.createElement("td");
  if (colspan !== null) td.setAttribute("colspan", colspan);
  return td;
};

afterEach(() => vi.restoreAllMocks());

describe("paste table bounds (#1093)", () => {
  it("a span reads as parseCellSpan reads it, clamped to CELL_SPAN_LIMITS.colspan", () => {
    expect(
      [null, "", "abc", "-5", "0", "3", "1000000"].map((s) => spanOf(cell(s))),
    ).toEqual([1, 1, 1, 1, 1, 3, CELL_SPAN_LIMITS.colspan]);
  });

  it("the shape is null past the column limit in the first row or the colgroup", () => {
    const [ok, wide, cols] = Array.from(
      body(
        '<table><tr><td colspan="999">a</td><td>b</td></tr></table>' +
          '<table><tr><td colspan="999">a</td><td colspan="2">b</td></tr></table>' +
          `<table><colgroup>${"<col>".repeat(1001)}</colgroup><tr><td>a</td></tr></table>`,
      ).querySelectorAll("table"),
    );
    expect(pasteTableShape(ok, ok.querySelector("tr")!)?.columns).toBe(1000);
    expect(pasteTableShape(wide, wide.querySelector("tr")!)).toBeNull();
    expect(pasteTableShape(cols, cols.querySelector("tr")!)).toBeNull();
  });

  it("the pre-pass reads each table's colgroup once and walks its first row once", () => {
    const root = body(
      '<table><colgroup><col width="100"><col></colgroup><tr><td>a</td><td>b</td></tr></table>' +
        '<table><tr><td colspan="2" width="300">a</td><td>b</td></tr></table>' +
        "<table><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>",
    );
    const firstRows = new Set<Element>(
      Array.from(root.querySelectorAll("table")).map(
        (t) => t.querySelector("tr")!,
      ),
    );
    const colgroupReads = vi.fn();
    const rowWalks = vi.fn();
    const qsa = Element.prototype.querySelectorAll;
    vi.spyOn(Element.prototype, "querySelectorAll").mockImplementation(
      function (this: Element, selector: string) {
        if (selector.includes("colgroup")) colgroupReads();
        return qsa.call(this, selector);
      },
    );
    const children = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "children",
    )!.get!;
    vi.spyOn(Element.prototype, "children", "get").mockImplementation(
      function (this: Element) {
        if (firstRows.has(this)) rowWalks();
        return children.call(this);
      },
    );
    normalizeTableColumnWidths(root);
    expect([colgroupReads.mock.calls.length, rowWalks.mock.calls.length]).toEqual(
      [3, 3],
    );
    vi.restoreAllMocks();
    expect(
      Array.from(root.querySelectorAll("table")).map((t) =>
        Array.from(t.querySelector("tr")!.children).map((c) =>
          c.getAttribute("colwidth"),
        ),
      ),
    ).toEqual([
      ["100", null],
      ["150,150", null],
      ["150", "150"],
    ]);
  });
});
