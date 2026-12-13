import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  RANGE_SELECTABLE_TYPES,
  RANGE_SELECTED_CLASS,
} from "./range-selected-blocks";

/**
 * wiki-v2 #1120: `selected-blocks.css` names each type of RANGE_SELECTABLE_TYPES again in its `.node-<type>` selectors.
 * jsdom applies no stylesheet, so this reads the CSS as text (as input-focus-css.test.ts does); the browser proof is
 * the B-53 e2e row.
 */
const css = readFileSync(join(__dirname, "selected-blocks.css"), "utf8");

type Rule = { selectors: string[]; body: string };

/** Splits a selector list at its top-level commas (never inside `:is(…)` or `:has(…)`). */
function splitList(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth++;
    else if (list[i] === ")") depth--;
    else if (list[i] === "," && depth === 0) {
      out.push(list.slice(start, i));
      start = i + 1;
    }
  }
  out.push(list.slice(start));
  return out.map((s) => s.trim().replace(/\(\s+/g, "(").replace(/\s+\)/g, ")"));
}

/** Flat `selector { body }` rules (an @media block's inner rules included), comments stripped. */
const rules: Rule[] = [
  ...css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .matchAll(/([^{}]+)\{([^{}]*)\}/g),
].map((m) => ({ selectors: splitList(m[1]), body: m[2].trim() }));

const declarations = (body: string): [string, string][] =>
  body
    .split(";")
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => {
      const i = d.indexOf(":");
      return [d.slice(0, i).trim(), d.slice(i + 1).trim()];
    });

const declares = (body: string, property: string, value: string) =>
  declarations(body).some(([p, v]) => p === property && v === value);

const names = (type: string) => new RegExp(`\\.node-${type}(?![\\w-])`);
const EDITABLE = '.ProseMirror.ProseMirror[contenteditable="true"]';
const NESTED_READ_ONLY = `${EDITABLE} .ProseMirror[contenteditable="false"]`;

describe("selected-blocks.css matches RANGE_SELECTABLE_TYPES (#1120)", () => {
  it("names exactly the listed types", () => {
    const named = new Set(
      [...css.matchAll(/\.node-([\w-]+)/g)].map((m) => m[1]),
    );
    expect([...named].sort()).toEqual([...RANGE_SELECTABLE_TYPES].sort());
  });

  it.each(RANGE_SELECTABLE_TYPES)(
    "%s: a node selection draws the ring on its box",
    (type) => {
      const painted = rules.some(
        (r) =>
          declares(r.body, "outline", "2px solid var(--ccc-block-ring)") &&
          r.selectors.some(
            (s) => names(type).test(s) && s.includes(".ProseMirror-selectednode"),
          ),
      );
      expect(painted).toBe(true);
    },
  );

  it.each(RANGE_SELECTABLE_TYPES)(
    "%s: a range tints its box and rings it",
    (type) => {
      const painted = rules.some(
        (r) =>
          declares(r.body, "background", "var(--ccc-range-tint)") &&
          declares(r.body, "box-shadow", "var(--ccc-range-shadow)") &&
          r.selectors.some(
            (s) =>
              names(type).test(s) &&
              s.includes(`.${RANGE_SELECTED_CLASS}`) &&
              s.endsWith("::after"),
          ),
      );
      expect(painted).toBe(true);
    },
  );

  it("every rule on a listed block is in an editable editor", () => {
    const blockSelectors = rules.flatMap((r) =>
      r.selectors.filter((s) => /\.node-/.test(s)),
    );
    expect(blockSelectors.length).toBeGreaterThan(10);
    expect(blockSelectors.filter((s) => !s.startsWith(EDITABLE))).toEqual([]);
  });
});

// A read-only editor nested in an editable one (a synced block's content) still matches the editable gate above.
describe("a nested read-only editor shows no feedback (#1120)", () => {
  it("resets every feedback variable on the nested read-only editor", () => {
    const reset = rules.find((r) => r.selectors.includes(NESTED_READ_ONLY));
    expect(reset).toBeDefined();
    expect(Object.fromEntries(declarations(reset!.body))).toEqual({
      "--ccc-block-ring": "transparent",
      "--ccc-range-tint": "transparent",
      "--ccc-range-shadow": "none",
      "--ccc-range-outline": "none",
    });
  });

  it("so every rule on a listed block paints only through those variables", () => {
    const PAINT = /^(outline|outline-color|background|background-color|box-shadow|border(-(top|right|bottom|left))?(-color)?)$/;
    const paints = rules
      .filter((r) => r.selectors.some((s) => /\.node-/.test(s)))
      .flatMap((r) => declarations(r.body))
      .filter(([p, v]) => PAINT.test(p) && v !== "none");
    expect(paints.length).toBeGreaterThanOrEqual(5);
    expect(
      paints.filter(([, v]) => !/var\(--ccc-(block-ring|range-[\w-]+)\)/.test(v)),
    ).toEqual([]);
  });
});

// Every other selected node (core.css: an outline, or a selected rule's top border, in #70cff8, 1.75:1 on white)
// takes the focus-ring colour from a11y-overrides.css, at a specificity above core.css's `.ProseMirror …` rules.
describe("a11y-overrides.css: the editor's node-selection colour (#1120)", () => {
  const overrides = readFileSync(
    join(__dirname, "../../../styles/a11y-overrides.css"),
    "utf8",
  );
  const flat = overrides.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
  const bodyOf = (selector: string) =>
    [...flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
      (m) => m[1].trim() === selector,
    )?.[2] ?? "";

  it("outlines a selected node in the focus-ring colour", () => {
    expect(
      declares(bodyOf(".ProseMirror.ProseMirror .ProseMirror-selectednode"), "outline-color", "var(--ccc-focus-ring)"),
    ).toBe(true);
  });

  it("tops a selected rule in the focus-ring colour", () => {
    expect(
      declares(bodyOf(".ProseMirror.ProseMirror hr.ProseMirror-selectednode"), "border-top-color", "var(--ccc-focus-ring)"),
    ).toBe(true);
  });
});
