import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  AllSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type Selection,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import "./selected-blocks.css";

/**
 * Marks the listed media and embed blocks that a text range or select-all fully covers (cccvu/wiki-v2#1087).
 * Tiptap 3.31 sets a node view's `selected` only for a node selection, and the browser paints no highlight on
 * these non-editable blocks, so without this a range shows nothing on them. Styling: `selected-blocks.css`, whose
 * `.node-<type>` lists match this one (`selected-blocks-css.test.ts`).
 */
export const RANGE_SELECTABLE_TYPES: readonly string[] = [
  "image",
  "video",
  "embed",
  "pdf",
  "attachment",
  "excalidraw",
  "drawio",
  "audio", // wiki-v2 #1120
];

export const RANGE_SELECTED_CLASS = "ccc-range-selected";

export const rangeSelectedBlocksKey = new PluginKey<RangeSelectedState>(
  "cccRangeSelectedBlocks",
);

export type CoveredBlock = { pos: number; node: PMNode };
type RangeSelectedState = { set: DecorationSet; key: string };

const SELECTABLE = new Set(RANGE_SELECTABLE_TYPES);

/** Listed blocks lying wholly inside a non-empty text selection or a select-all; none for any other selection. */
export function coveredBlocks(
  selection: Selection,
  doc: PMNode,
): CoveredBlock[] {
  if (selection.empty) return [];
  if (
    !(selection instanceof TextSelection) &&
    !(selection instanceof AllSelection)
  )
    return [];
  const { from, to } = selection;
  const found: CoveredBlock[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (SELECTABLE.has(node.type.name)) {
      if (pos >= from && pos + node.nodeSize <= to) found.push({ pos, node });
      return false;
    }
    return !node.isTextblock && !node.isAtom;
  });
  return found;
}

const keyOf = (blocks: CoveredBlock[]): string =>
  blocks
    .map(({ pos, node }) => `${pos}:${node.type.name}:${node.nodeSize}`)
    .join(",");

function build(blocks: CoveredBlock[], doc: PMNode): RangeSelectedState {
  return {
    key: keyOf(blocks),
    set: blocks.length
      ? DecorationSet.create(
          doc,
          blocks.map(({ pos, node }) =>
            Decoration.node(pos, pos + node.nodeSize, {
              class: RANGE_SELECTED_CLASS,
            }),
          ),
        )
      : DecorationSet.empty,
  };
}

// A doc change always rebuilds (never maps), so a block replaced, resized or retyped in place can't keep a stale
// mark; a selection-only change keeps the previous set while the covered blocks are the same.
export function rangeSelectedBlocksPlugin(): Plugin<RangeSelectedState> {
  return new Plugin<RangeSelectedState>({
    key: rangeSelectedBlocksKey,
    state: {
      init: (_config, state) =>
        build(coveredBlocks(state.selection, state.doc), state.doc),
      apply: (tr, prev, _old, state) => {
        if (!tr.docChanged && !tr.selectionSet) return prev;
        const blocks = coveredBlocks(state.selection, state.doc);
        if (!tr.docChanged && keyOf(blocks) === prev.key) return prev;
        return build(blocks, state.doc);
      },
    },
    props: {
      decorations: (state) => rangeSelectedBlocksKey.getState(state)?.set,
    },
  });
}

export const CccRangeSelectedBlocks = Extension.create({
  name: "cccRangeSelectedBlocks",
  addProseMirrorPlugins() {
    return [rangeSelectedBlocksPlugin()];
  },
});
