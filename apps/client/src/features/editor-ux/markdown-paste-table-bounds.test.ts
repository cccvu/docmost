import { describe, expect, it } from "vitest";
import { markdownToHtml } from "@docmost/editor-ext";
import { normalizeTableColumnWidths } from "@/features/editor/extensions/markdown-clipboard";

/**
 * CCC #1037: the Markdown paste pre-pass derives `colwidth` from `colspan`, `<colgroup>` and cell widths before the
 * pasted HTML reaches the schema, exactly as the server import pre-pass does (UPSTREAM_MODIFICATIONS §314, its spec
 * `editor-compat/import/table-column-widths.spec.ts`). Spans are read as editor-ext's `parseCellSpan` reads them (1 when
 * missing, not a finite number or below 1, at most HTML's 1000), a table wider than 1000 columns keeps the schema
 * default, and one paste writes at most 20,000 widths. Honest tables come out as before.
 */

const COLUMN_LIMIT = 1000;
const PASTE_BUDGET = 20_000;

function body(html: string): HTMLElement {
  return new window.DOMParser().parseFromString(
    `<body>${html}</body>`,
    "text/html",
  ).body;
}

function normalize(html: string): HTMLElement {
  const root = body(html);
  normalizeTableColumnWidths(root);
  return root;
}

/** The first row of a table as the paste pre-pass picks it. */
function firstRow(table: Element): Element | null {
  return (
    table.querySelector(":scope > tbody > tr") ??
    table.querySelector(":scope > thead > tr") ??
    table.querySelector(":scope > tr")
  );
}

/** Each table's first-row `colwidth` values, in document order; `undefined` where a cell has none. */
function firstRowColwidths(root: Element): (string | undefined)[][] {
  return Array.from(root.querySelectorAll("table")).map((table) =>
    Array.from(firstRow(table)?.children ?? [])
      .filter((c) => c.tagName === "TD" || c.tagName === "TH")
      .map((cell) => cell.getAttribute("colwidth") ?? undefined),
  );
}

const entries = (colwidth: string | undefined): number =>
  colwidth === undefined ? 0 : colwidth.split(",").length;

const row = (cells: string): string =>
  `<table><tbody><tr>${cells}</tr><tr><td>x</td></tr></tbody></table>`;

describe("#1037 paste table column widths", () => {
  it("T1: colspan 1e6 with a width gives exactly 1000 entries", () => {
    const [[cw]] = firstRowColwidths(
      normalize(row('<td colspan="1000000" width="1000000">a</td>')),
    );
    expect(entries(cw)).toBe(COLUMN_LIMIT);
    expect(new Set(cw!.split(","))).toEqual(new Set(["1000"]));
  });

  it("T2: colspan 1e6 without a width gives exactly 1000 default entries", () => {
    const [[cw]] = firstRowColwidths(
      normalize(row('<td colspan="1000000">a</td>')),
    );
    expect(entries(cw)).toBe(COLUMN_LIMIT);
    expect(new Set(cw!.split(","))).toEqual(new Set(["150"]));
  });

  it("T3: a span that is negative, zero or not a number reads as 1", () => {
    expect(() => normalize(row('<td colspan="-5">a</td>'))).not.toThrow();
    for (const span of ["-5", "0", "abc", ""]) {
      expect(
        firstRowColwidths(
          normalize(row(`<td colspan="${span}">a</td><td>b</td>`)),
        ),
      ).toEqual([["150", "150"]]);
    }
    // The writer's own read: a cell that already has a colwidth still advances by its clamped span.
    expect(
      firstRowColwidths(
        normalize(row('<td colwidth="77" colspan="-5">a</td><td>b</td>')),
      ),
    ).toEqual([["77", "150"]]);
  });

  it("T4: a table wider than 1000 columns gets no widths; exactly 1000 does", () => {
    expect(
      firstRowColwidths(
        normalize(row('<td colspan="600">a</td><td colspan="600">b</td>')),
      ),
    ).toEqual([[undefined, undefined]]);
    expect(
      firstRowColwidths(
        normalize(
          row(
            '<td colspan="600" width="600">a</td><td colspan="600" width="600">b</td>',
          ),
        ),
      ),
    ).toEqual([[undefined, undefined]]);
    const many = row('<td colspan="1000">a</td>'.repeat(50));
    expect(
      firstRowColwidths(normalize(many))[0].every((cw) => cw === undefined),
    ).toBe(true);

    const [[a, b]] = firstRowColwidths(
      normalize(row('<td colspan="500">a</td><td colspan="500">b</td>')),
    );
    expect([entries(a), entries(b)]).toEqual([500, 500]);
  });

  it("T5: a colgroup of more than 1000 columns gets no widths; exactly 1000 does", () => {
    const colgroup = (n: number) =>
      `<table><colgroup>${'<col width="10">'.repeat(n)}</colgroup><tbody><tr><td>a</td></tr></tbody></table>`;
    expect(firstRowColwidths(normalize(colgroup(COLUMN_LIMIT + 1)))).toEqual([
      [undefined],
    ]);
    expect(firstRowColwidths(normalize(colgroup(COLUMN_LIMIT)))).toEqual([
      ["10"],
    ]);
  });

  it("T6: a paste gets at most 20,000 widths; the table that would pass it ends normalization", () => {
    const html =
      row('<td colspan="1000">a</td>').repeat(21) +
      row("<td>small</td><td>two</td>");
    const widths = firstRowColwidths(normalize(html));
    expect(
      widths.slice(0, 20).every(([cw]) => entries(cw) === COLUMN_LIMIT),
    ).toBe(true);
    // The 21st table would pass the budget, so neither it nor the small table after it is written.
    expect(widths.slice(20)).toEqual([[undefined], [undefined, undefined]]);
    expect(
      widths.reduce((sum, [cw]) => sum + entries(cw), 0),
    ).toBeLessThanOrEqual(PASTE_BUDGET);

    // 20 × 999 leaves 20: a table of 21 ends normalization, so the one-column table after it is not written either.
    const ends =
      row('<td colspan="999">a</td>').repeat(20) +
      row('<td colspan="21">b</td>') +
      row("<td>c</td>");
    expect(
      firstRowColwidths(normalize(ends)).map(([cw]) => entries(cw)),
    ).toEqual([...Array(20).fill(999), 0, 0]);
  });

  it("T7: honest tables come out as before (golden)", () => {
    const md = markdownToHtml(
      "| h1 | h2 | h3 |\n| --- | --- | --- |\n| 1 | 2 | 3 |",
    ) as string;
    expect(firstRowColwidths(normalize(md))).toEqual([["150", "150", "150"]]);
    expect(
      normalize(
        '<table><colgroup><col width="100"><col style="width: 200px"></colgroup><tr><td>a</td><td>b</td></tr></table>',
      ).innerHTML,
    ).toBe(
      '<table><colgroup><col width="100"><col style="width: 200px"></colgroup><tbody><tr><td colwidth="100">a</td><td colwidth="200">b</td></tr></tbody></table>',
    );
    expect(
      normalize('<table><tr><td colspan="2" width="300">a</td></tr></table>')
        .innerHTML,
    ).toBe(
      '<table><tbody><tr><td colspan="2" width="300" colwidth="150,150">a</td></tr></tbody></table>',
    );
    expect(
      normalize('<table><tr><td colwidth="77">a</td><td>b</td></tr></table>')
        .innerHTML,
    ).toBe(
      '<table><tbody><tr><td colwidth="77">a</td><td colwidth="150">b</td></tr></tbody></table>',
    );
  });

  it("T8: a second pass over the same markup is identical", () => {
    const html =
      row('<td width="80">a</td><td colspan="2" style="width: 120px">b</td>') +
      row('<td colspan="1000">a</td>').repeat(25) +
      row('<td colspan="5000" width="9">a</td><td colspan="-3">b</td>') +
      '<table><colgroup><col width="100"><col></colgroup><tr><td>a</td><td>b</td></tr></table>';
    const root = normalize(html);
    const once = root.innerHTML;
    normalizeTableColumnWidths(root);
    expect(root.innerHTML).toBe(once);
  });
});
