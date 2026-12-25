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
 */

const SOURCE = "data-ccc-math-source";

interface ElementLike {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  textContent: string | null;
}

interface NodeLike {
  cloneNode(deep?: boolean): unknown;
  getElementsByTagName?(name: string): ArrayLike<ElementLike>;
}

/** `getElementsByTagName`, never a selector query: see strip-colgroup.ts (jsdom keeps the document reachable). */
const mathBlocks = (root: NodeLike): ElementLike[] =>
  typeof root?.getElementsByTagName === "function"
    ? Array.from(root.getElementsByTagName("div")).filter((el) => el.getAttribute("data-type") === "mathBlock")
    : [];

export function keepMathBlockSource<T>(input: T): T {
  let root: NodeLike;
  if (typeof input === "string") {
    if (!input.includes("mathBlock") || typeof DOMParser === "undefined") return input;
    const doc = new DOMParser().parseFromString(`<x-turndown id="turndown-root">${input}</x-turndown>`, "text/html");
    root = doc.getElementById("turndown-root") as unknown as NodeLike;
  } else {
    if (mathBlocks(input as unknown as NodeLike).length === 0) return input;
    root = (input as unknown as NodeLike).cloneNode(true) as NodeLike;
  }
  for (const el of mathBlocks(root)) el.setAttribute(SOURCE, el.textContent ?? "");
  return root as unknown as T;
}

/**
 * The formula's Markdown: its kept text, trimmed, then Turndown's text steps (`process` in @joplin/turndown: the
 * service's `escape`, then `<…>` as `&lt;…&gt;`). `content` (Turndown's own, whitespace collapsed) when nothing was kept.
 */
export function mathBlockMarkdown(content: string, node: ElementLike, service: { escape(text: string): string }): string {
  const source = node.getAttribute(SOURCE);
  if (source === null) return content;
  return service.escape(source.trim()).replace(/<(.+?)>/g, "&lt;$1&gt;");
}
