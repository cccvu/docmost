/**
 * CCC #1587, #1591 — a bare URL glued to what follows it ends where its text does. Fork-owned; used by `htmlToMarkdown`
 * in markdown/utils/turndown.utils.ts, with `urlEndRule` (literal-escape.ts).
 *
 * marked's GFM autolink takes a bare URL up to the next space or `<`. A text `<` is written `&lt;` and inline code opens
 * with a backtick, so a URL glued to either took it in on read-back: the link grew, or the code never opened and its
 * text read back as Markdown and HTML. The text escape cannot end the URL: Turndown's pair step runs after it on every
 * text node and would write any `<…>` it added as text, so only a rule can. `endGluedUrls` wraps each such URL in a
 * `<span data-ccc-url-end>` before Turndown sees the DOM, and `urlEndRule` writes the span.
 *
 * A URL is wrapped only when it would take in what follows: a `<` right after it in its text node, or, when it ends the
 * node, a next leaf (`adjacentLeaf`) that is inline code or text starting with `<`. Text Turndown writes as code, a
 * link label (marked never autolinks there), a toggle title (inline HTML) and math are skipped. The search is one walk,
 * and each parent of a glued URL is rebuilt once (`wrapAll`), so the pass is linear.
 *
 * Input forms as in math-block-source.ts: a DOM node (the engine) is searched first and cloned only when a URL is
 * wrapped, which the engine's root makes a no-op; a string is parsed the way Turndown parses it in a browser, and
 * passed through when it holds no URL or there is no `DOMParser` (Node: the engine always passes a node).
 */

import { URL_END, bareUrlSpans } from "./literal-escape";
import type { TurndownRoot } from "./math-block-source";
import { type TurndownDomNode, adjacentLeaf, isBlockNode } from "./turndown-node";

interface DomNode extends TurndownDomNode {
  ownerDocument: Document;
  cloneNode(deep?: boolean): unknown;
  removeChild(child: unknown): unknown;
  appendChild(child: unknown): unknown;
}

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
const URL_HINT = /(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\/|www\./;
/** A code block is `<pre><code>`; a `<pre>` alone is written as text, so it is searched. */
const SKIPPED = new Set(["CODE", "A", "SUMMARY"]);
const MATH = new Set(["mathInline", "mathBlock"]);

const skipped = (el: DomNode): boolean => SKIPPED.has(el.nodeName) || MATH.has(el.getAttribute?.("data-type") ?? "");

/** Whether the leaf after `text` in its block is inline code or text starting with `<`. */
function gluedToNext(text: DomNode): boolean {
  const leaf = adjacentLeaf(text, true, { isBlock: isBlockNode });
  if (leaf === null || leaf.nodeType !== TEXT_NODE) return false;
  if ((leaf.nodeValue ?? "").startsWith("<")) return true;
  for (let at = leaf.parentNode; at && !isBlockNode(at); at = at.parentNode) if (at.nodeName === "CODE") return true;
  return false;
}

/** The `[start, end)` pairs of the bare URLs in `text` that would take in what follows them. */
function gluedSpans(text: DomNode): number[] {
  const value = text.nodeValue ?? "";
  const spans = bareUrlSpans(value);
  const glued: number[] = [];
  for (let k = 0; k < spans.length; k += 2) {
    const end = spans[k + 1];
    if (value.charCodeAt(end) === 60 /* < */ || (end === value.length && gluedToNext(text))) {
      glued.push(spans[k], end);
    }
  }
  return glued;
}

/** Every text node under `root` outside the skipped elements that holds a glued URL, with its spans. Linear. */
function findGlued(root: DomNode): Array<[DomNode, number[]]> {
  const found: Array<[DomNode, number[]]> = [];
  let at = root.firstChild as DomNode | null;
  while (at !== null) {
    if (at.nodeType === ELEMENT_NODE && at.firstChild !== null && !skipped(at)) {
      at = at.firstChild as DomNode;
      continue;
    }
    if (at.nodeType === TEXT_NODE && at.nodeValue && URL_HINT.test(at.nodeValue)) {
      const spans = gluedSpans(at);
      if (spans.length > 0) found.push([at, spans]);
    }
    while (at !== root && at.nextSibling === null) at = at.parentNode as DomNode;
    if (at === root) break;
    at = at.nextSibling as DomNode;
  }
  return found;
}

/** Appends `text`'s pieces to `out`, each glued URL in a marked span. */
function appendPieces(out: DocumentFragment, text: DomNode, spans: number[]): void {
  const doc = text.ownerDocument;
  const value = text.nodeValue ?? "";
  let from = 0;
  for (let k = 0; k < spans.length; k += 2) {
    if (spans[k] > from) out.appendChild(doc.createTextNode(value.slice(from, spans[k])));
    const span = doc.createElement("span");
    span.setAttribute(URL_END, "");
    span.appendChild(doc.createTextNode(value.slice(spans[k], spans[k + 1])));
    out.appendChild(span);
    from = spans[k + 1];
  }
  if (from < value.length) out.appendChild(doc.createTextNode(value.slice(from)));
}

/**
 * Rebuilds each parent of a glued URL once, its children taken from the front and appended back: jsdom finds a child's
 * index by walking its siblings on every insert before it or replace, which would make one edit per URL quadratic.
 */
function wrapAll(found: Array<[DomNode, number[]]>): void {
  const byParent = new Map<DomNode, Map<DomNode, number[]>>();
  for (const [text, spans] of found) {
    const parent = text.parentNode as DomNode;
    const glued = byParent.get(parent) ?? new Map<DomNode, number[]>();
    byParent.set(parent, glued.set(text, spans));
  }
  for (const [parent, glued] of byParent) {
    const children = parent.ownerDocument.createDocumentFragment();
    for (let child = parent.firstChild as DomNode | null; child !== null; child = parent.firstChild as DomNode | null) {
      const spans = glued.get(child);
      if (spans === undefined) children.appendChild(child as unknown as Node);
      else {
        parent.removeChild(child);
        appendPieces(children, child, spans);
      }
    }
    parent.appendChild(children);
  }
}

export function endGluedUrls(input: string | TurndownRoot): string | TurndownRoot {
  let root: DomNode;
  let found: Array<[DomNode, number[]]>;
  if (typeof input === "string") {
    if (typeof DOMParser === "undefined" || !URL_HINT.test(input)) return input;
    const doc = new DOMParser().parseFromString(`<x-turndown id="turndown-root">${input}</x-turndown>`, "text/html");
    root = doc.getElementById("turndown-root") as unknown as DomNode;
    found = findGlued(root);
    if (found.length === 0) return input;
  } else {
    const node = input as unknown as DomNode;
    if (node === null || typeof node !== "object" || !("firstChild" in node)) return input;
    found = findGlued(node);
    if (found.length === 0) return input;
    root = node.cloneNode(true) as DomNode;
    if (root !== node) found = findGlued(root);
  }
  wrapAll(found);
  return root as unknown as TurndownRoot;
}
