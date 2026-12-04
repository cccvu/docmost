// #756: the client twin of the server's render-gate sweep (apps/server/src/editor-compat/render-gate.fitness.spec.ts).
// Stored editor JSON is not normalized on ingest, so the render path is the only CSS gate, and the live editor renders
// with the CLIENT schema (`mainExtensions`). This sets every attribute of every node and mark of that schema, one at a
// time, to a hostile value and asserts that no style the schema's renderHTML produces carries it. A client-only
// extension, or an upstream merge that adds an attribute rendering author input into inline CSS, turns this red.
// Anti-vacuity: the same harness flags the stock extensions the gates replaced.
//
// It reads the raw renderHTML output (each node's and mark's toDOM spec), not serialized DOM, so jsdom's CSS
// normalization cannot hide a sink. React node views are not exercised: they render from the same attributes in
// component code, outside the schema.
//
// The barrel imports src/main.tsx (which mounts the app on #root) through the page queries; stub it so the barrel
// evaluates under jsdom without mounting anything (as collab-schema-parity.test.ts does).
import { describe, expect, it, vi } from "vitest";
import { getSchema, type Extensions } from "@tiptap/core";
import type { DOMOutputSpec, Mark, Node as PMNode } from "@tiptap/pm/model";
import { StarterKit } from "@tiptap/starter-kit";
import { TextStyle } from "@tiptap/extension-text-style";
import { Color } from "@tiptap/extension-color";
import { Highlight } from "@docmost/editor-ext";

vi.mock("@/main.tsx", () => ({ queryClient: {} }));

import { mainExtensions } from "@/features/editor/extensions/extensions";

const MARKER = "attacker.example";
const HOSTILE: unknown[] = [
  `x; background-image:url(https://${MARKER}/a)`,
  // The trailing custom property swallows a suffix the renderer appends (`px`), as a real payload would.
  `1px; background-image:url(https://${MARKER}/b); --ccc-tail:`,
  [`x; background-image:url(https://${MARKER}/c)`],
  [`1px; background-image:url(https://${MARKER}/d); --ccc-tail:`],
];

/** Attributes a node needs before its renderHTML renders at all. */
const BASE_ATTRS: Record<string, Record<string, unknown>> = {
  youtube: { src: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
};

/**
 * Pre-existing upstream renderHTML throws on a NON-STRING value (it calls a string method on it). A throw renders
 * nothing, so it is no CSS sink; it is pinned so a new throw (which would hide that attribute from this test) is
 * seen. The server sweep pins the same set.
 */
const KNOWN_THROWS = new Set([
  "node tableCell.backgroundColorName",
  "node tableHeader.backgroundColorName",
  "node audio.src",
  "node pdf.src",
  "node attachment.url",
  "node embed.src",
  "node youtube.src",
  "mark link.href",
  "mark highlight.colorName",
]);

type Json = {
  type: string;
  attrs?: Record<string, unknown>;
  content?: Json[];
  text?: string;
  marks?: Json[];
};

const para: Json = { type: "paragraph" };

/** A document that holds `node` where its renderer runs (cells and rows inside a table). */
function placeNode(node: Json): Json {
  if (node.type === "tableCell" || node.type === "tableHeader") {
    return {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            { type: "tableRow", content: [{ ...node, content: [para] }] },
          ],
        },
      ],
    };
  }
  if (node.type === "tableRow") {
    return {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            { ...node, content: [{ type: "tableCell", content: [para] }] },
          ],
        },
      ],
    };
  }
  return { type: "doc", content: [node] };
}

/** Every `style` value in a toDOM spec: attribute objects of array specs, and styles on DOM nodes. */
function styles(
  spec: DOMOutputSpec | { dom: unknown } | null | undefined,
  out: string[],
): void {
  // A string is a text node and a number is the content hole (0): neither carries attributes.
  if (spec == null || typeof spec !== "object") return;
  if (typeof Node !== "undefined" && spec instanceof Node) {
    const el = spec as Element;
    for (const node of [
      el,
      ...Array.from(el.querySelectorAll?.("[style]") ?? []),
    ]) {
      const style = (node as Element).getAttribute?.("style");
      if (style) out.push(style);
    }
    return;
  }
  if (!Array.isArray(spec)) {
    if ("dom" in spec) styles((spec as { dom: DOMOutputSpec }).dom, out);
    return;
  }
  for (const part of spec.slice(1)) {
    if (
      part &&
      typeof part === "object" &&
      !Array.isArray(part) &&
      !(part instanceof Node)
    ) {
      const style = (part as Record<string, unknown>).style;
      if (style != null) out.push(String(style));
    } else {
      styles(part as DOMOutputSpec, out);
    }
  }
}

interface Sweep {
  sinks: string[];
  threw: string[];
  rendered: number;
}

function sweep(extensions: Extensions): Sweep {
  const schema = getSchema(extensions);
  const sinks = new Set<string>();
  const threw = new Set<string>();
  let rendered = 0;
  const run = (label: string, json: Json) => {
    const found: string[] = [];
    try {
      const doc = schema.nodeFromJSON(json);
      const visit = (node: PMNode) => {
        styles(node.type.spec.toDOM?.(node), found);
        node.marks.forEach((mark: Mark) =>
          styles(mark.type.spec.toDOM?.(mark, true), found),
        );
      };
      doc.descendants((node) => {
        visit(node);
      });
    } catch {
      threw.add(label);
      return;
    }
    rendered++;
    if (found.some((style) => style.includes(MARKER))) sinks.add(label);
  };
  for (const [name, type] of Object.entries(schema.nodes)) {
    if (name === "text" || name === "doc") continue;
    for (const attr of Object.keys(type.spec.attrs ?? {})) {
      for (const value of HOSTILE) {
        run(
          `node ${name}.${attr}`,
          placeNode({
            type: name,
            attrs: { ...BASE_ATTRS[name], [attr]: value },
          }),
        );
      }
    }
  }
  for (const [name, type] of Object.entries(schema.marks)) {
    for (const attr of Object.keys(type.spec.attrs ?? {})) {
      for (const value of HOSTILE) {
        run(`mark ${name}.${attr}`, {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "x",
                  marks: [{ type: name, attrs: { [attr]: value } }],
                },
              ],
            },
          ],
        });
      }
    }
  }
  return { sinks: [...sinks].sort(), threw: [...threw].sort(), rendered };
}

describe("render gate across the whole client schema (#756)", () => {
  const result = sweep(mainExtensions);

  it("no attribute of any node or mark renders a hostile value into inline CSS", () => {
    expect(result.sinks).toEqual([]);
  });

  it("every attribute was actually rendered", () => {
    // A throw hides an attribute from this test: render it (BASE_ATTRS) or pin it here with its reason.
    expect(result.threw.filter((label) => !KNOWN_THROWS.has(label))).toEqual(
      [],
    );
    expect(result.rendered).toBeGreaterThan(400);
  });

  it("anti-vacuity: the harness flags the stock colour and highlight marks the gates replaced", () => {
    const stock = sweep([
      StarterKit,
      TextStyle,
      Color,
      Highlight.configure({ multicolor: true }),
    ]);
    expect(stock.sinks).toEqual(
      expect.arrayContaining(["mark highlight.color", "mark textStyle.color"]),
    );
  });
});
