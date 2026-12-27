/**
 * CCC #1445 — a block formula keeps its line breaks in Markdown. Fork-owned; used by `htmlToMarkdown` and the
 * `mathBlock` rule in markdown/utils/turndown.utils.ts.
 *
 * Turndown collapses every run of HTML whitespace in the input's text before any rule runs (`collapseWhitespace`, called
 * from `RootNode` in @joplin/turndown; it skips only `<pre>`, or `<code>` too with `preformattedCode`, which would change
 * every code span), so a formula's line breaks became spaces and a `%` comment took in the lines after it.
 * `keepMathBlockSource` copies each block formula's text into an attribute before Turndown sees the DOM, and
 * `mathBlockMarkdown` writes that text through the same steps Turndown applies to a text node.
 *
 * Input forms as in strip-colgroup.ts: a DOM node (the engine) is cloned first, which the engine's root makes a no-op;
 * a string that holds a block formula is parsed the way Turndown parses it in a browser (the same wrapper), so the SPA
 * gets the same output. A string with no `DOMParser` (Node) is passed through: the engine always passes a node.
 * The result may be a DOM node for a string too, so its type admits only `turndown()`: it is the last step before it.
 */

import { escapeLabel } from "./literal-escape";

const SOURCE = "data-ccc-math-source";

interface ElementLike {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  textContent: string | null;
}

/** A DOM node as Turndown takes it (`turndown(html: string | Node)`). */
export interface TurndownRoot {
  cloneNode(deep?: boolean): unknown;
  getElementsByTagName?(name: string): ArrayLike<ElementLike>;
}

/** `getElementsByTagName`, never a selector query: see strip-colgroup.ts (jsdom keeps the document reachable). */
const mathBlocks = (root: TurndownRoot): ElementLike[] =>
  typeof root?.getElementsByTagName === "function"
    ? Array.from(root.getElementsByTagName("div")).filter((el) => el.getAttribute("data-type") === "mathBlock")
    : [];

export function keepMathBlockSource(input: string | TurndownRoot): string | TurndownRoot {
  let root: TurndownRoot;
  if (typeof input === "string") {
    if (!input.includes("mathBlock") || typeof DOMParser === "undefined") return input;
    const doc = new DOMParser().parseFromString(`<x-turndown id="turndown-root">${input}</x-turndown>`, "text/html");
    root = doc.getElementById("turndown-root") as unknown as TurndownRoot;
  } else {
    if (mathBlocks(input).length === 0) return input;
    root = input.cloneNode(true) as TurndownRoot;
  }
  for (const el of mathBlocks(root)) el.setAttribute(SOURCE, el.textContent ?? "");
  return root;
}

/**
 * The formula's Markdown: its kept text, trimmed, escaped as label text (`escapeLabel`, CCC #1589: Turndown's escape,
 * then every `<` and each `>` Turndown's pair step would close as `&lt;`/`&gt;`, across a line break too, and a character
 * reference's `&` as `\&`), so no raw tag is written and the reader gives the source back. `content` (Turndown's own,
 * whitespace collapsed, escaped as text) when nothing was kept.
 */
export function mathBlockMarkdown(content: string, node: ElementLike): string {
  const source = node.getAttribute(SOURCE);
  if (source === null) return content;
  return escapeLabel(source.trim());
}
