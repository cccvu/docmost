/**
 * CCC #1587, #1591, #1620 — a bare URL in text reads back as written. Fork-owned; used by `htmlToMarkdown` in
 * markdown/utils/turndown.utils.ts, with `linkRule` (literal-escape.ts).
 *
 * marked's GFM autolink takes a bare URL up to the next space or `<`, keeping its text as written. Written as text, a
 * URL changed on read-back when it was glued to what follows (an escaped `<`, inline code, a mark, a link: the link
 * grew and took them in), or when the text escape changed a character in it (`a_b$c` → `a_b\$c`: the `\` landed in the
 * link text and href). The text escape cannot end or keep it: Turndown's pair step runs after it on every text node and
 * would write any `<…>` it added as text, so only a rule can. A `&` in the URL stays as written, but one in the tail
 * marked's trim gives back to the text (`https://e.x/a&copy;`) is escaped there as text, and the escape would join it.
 * `endGluedUrls` makes each such URL a real link before Turndown sees the DOM, `<a href>` + the rest of its text, and
 * `linkRule` writes it bare, as `<url>` or as `[label](href)`.
 *
 * The link is the URL as marked reads it (`markedUrl`: marked's own tokenizer, trim included) with the href marked writes
 * for it, character references left as they are; the trimmed tail stays text. A URL is made a link only when it would
 * not read back: a `<` right after it in its text node, or, when it ends the node, a next leaf glued to it
 * (`gluedAfter`); or a character in it the escape changes (`stockEscape`, and `escapeColonRuns` for a `:::`, CCC #1713);
 * or a `&` in its trimmed tail.
 * Text Turndown writes as code, a link label (marked never autolinks there), a toggle title (inline HTML) and math are
 * skipped. The search is one walk, and each parent of such a URL is rebuilt once (`wrapAll`), so the pass is linear.
 * marked's trim is quadratic on a long trailing run, so a URL over `MAX_URL` characters is not read by it: a glued one
 * is marked with `URL_END` instead, and `urlEndRule` (literal-escape.ts) ends it with `<!---->`; one only the escape
 * changes is left as text.
 *
 * Input forms as in math-block-source.ts: a DOM node (the engine) is searched first and cloned only when a URL is
 * wrapped, which the engine's root makes a no-op; a string is parsed the way Turndown parses it in a browser, and
 * passed through when it holds no URL or there is no `DOMParser` (Node: the engine always passes a node).
 */

import { Lexer, Tokenizer, marked } from "marked";
import { URL_END, bareUrlSpans, escapeColonRuns, gluedAfter, stockEscape } from "./literal-escape";
import type { TurndownRoot } from "./math-block-source";
import type { TurndownDomNode } from "./turndown-node";

interface DomNode extends TurndownDomNode {
  ownerDocument: Document;
  cloneNode(deep?: boolean): unknown;
  removeChild(child: unknown): unknown;
  appendChild(child: unknown): unknown;
}

/** A bare URL made a link: `[start, end)` in its text node, and the href; null for a glued URL over `MAX_URL`. */
type UrlLink = [number, number, string | null];

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
const URL_HINT = /(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\/|www\./;
/** A code block is `<pre><code>`; a `<pre>` alone is written as text, so it is searched. */
const SKIPPED = new Set(["CODE", "A", "SUMMARY"]);
const MATH = new Set(["mathInline", "mathBlock"]);
/** @internal The longest URL made a link (see the header). */
export const MAX_URL = 2048;

const skipped = (el: DomNode): boolean => SKIPPED.has(el.nodeName) || MATH.has(el.getAttribute?.("data-type") ?? "");

/** @internal The href marked writes for a URL token (its `cleanUrl`), null when it writes no link. */
export function readBackHref(href: string): string | null {
  try {
    return encodeURI(href).replace(/%25/g, "%");
  } catch {
    return null;
  }
}

let tokenizerFor: { options: object; tokenizer: Tokenizer } | undefined;
/**
 * A tokenizer with the reader's rules: a Lexer sets them from the reader's options. Rebuilt when those change
 * (`marked.use` replaces `marked.defaults`); `url()` keeps no state between calls.
 */
function urlTokenizer(): Tokenizer {
  if (tokenizerFor?.options !== marked.defaults) {
    const tokenizer = new Tokenizer();
    new Lexer({ ...marked.defaults, tokenizer });
    tokenizerFor = { options: marked.defaults, tokenizer };
  }
  return tokenizerFor.tokenizer;
}

/**
 * @internal The URL marked reads at the start of `span` (a `bareUrlSpans` span) with its read-back href, by marked's
 * own `url` tokenizer with the reader's options; null if it reads none.
 */
export function markedUrl(span: string): { url: string; href: string } | null {
  const token = urlTokenizer().url(span);
  if (token?.type !== "link" || token.raw === "" || !span.startsWith(token.raw)) return null;
  const href = readBackHref(token.href);
  return href === null ? null : { url: token.raw, href };
}

/** The bare URLs in `text` that would not read back as written, as links. */
function urlLinks(text: DomNode): UrlLink[] {
  const value = text.nodeValue ?? "";
  const spans = bareUrlSpans(value);
  const links: UrlLink[] = [];
  for (let k = 0; k < spans.length; k += 2) {
    const [start, end] = [spans[k], spans[k + 1]];
    const span = value.slice(start, end);
    const glued = value.charCodeAt(end) === 60 /* < */ || (end === value.length && gluedAfter(text));
    if (span.length > MAX_URL) {
      if (glued) links.push([start, end, null]);
      continue;
    }
    const unchanged = !glued && escapeColonRuns(stockEscape(span)) === span;
    if (unchanged && !span.includes("&")) continue;
    const read = markedUrl(span);
    if (read === null || (unchanged && !span.includes("&", read.url.length))) continue;
    links.push([start, start + read.url.length, read.href]);
  }
  return links;
}

/** Every text node under `root` outside the skipped elements with a URL to make a link, with its links. Linear. */
function findUrlLinks(root: DomNode): Array<[DomNode, UrlLink[]]> {
  const found: Array<[DomNode, UrlLink[]]> = [];
  let at = root.firstChild as DomNode | null;
  while (at !== null) {
    if (at.nodeType === ELEMENT_NODE && at.firstChild !== null && !skipped(at)) {
      at = at.firstChild as DomNode;
      continue;
    }
    if (at.nodeType === TEXT_NODE && at.nodeValue && URL_HINT.test(at.nodeValue)) {
      const links = urlLinks(at);
      if (links.length > 0) found.push([at, links]);
    }
    while (at !== root && at.nextSibling === null) at = at.parentNode as DomNode;
    if (at === root) break;
    at = at.nextSibling as DomNode;
  }
  return found;
}

/** Appends `text`'s pieces to `out`, each URL to make a link as `<a href>`, each over `MAX_URL` in a marked span. */
function appendPieces(out: DocumentFragment, text: DomNode, links: UrlLink[]): void {
  const doc = text.ownerDocument;
  const value = text.nodeValue ?? "";
  let from = 0;
  for (const [start, end, href] of links) {
    if (start > from) out.appendChild(doc.createTextNode(value.slice(from, start)));
    const el = doc.createElement(href === null ? "span" : "a");
    if (href === null) el.setAttribute(URL_END, "");
    else el.setAttribute("href", href);
    el.appendChild(doc.createTextNode(value.slice(start, end)));
    out.appendChild(el);
    from = end;
  }
  if (from < value.length) out.appendChild(doc.createTextNode(value.slice(from)));
}

/**
 * Rebuilds each parent of a URL to make a link once, its children taken from the front and appended back: jsdom finds
 * a child's index by walking its siblings on every insert before it or replace, which would make one edit per URL
 * quadratic.
 */
function wrapAll(found: Array<[DomNode, UrlLink[]]>): void {
  const byParent = new Map<DomNode, Map<DomNode, UrlLink[]>>();
  for (const [text, links] of found) {
    const parent = text.parentNode as DomNode;
    const linked = byParent.get(parent) ?? new Map<DomNode, UrlLink[]>();
    byParent.set(parent, linked.set(text, links));
  }
  for (const [parent, linked] of byParent) {
    const children = parent.ownerDocument.createDocumentFragment();
    for (let child = parent.firstChild as DomNode | null; child !== null; child = parent.firstChild as DomNode | null) {
      const links = linked.get(child);
      if (links === undefined) children.appendChild(child as unknown as Node);
      else {
        parent.removeChild(child);
        appendPieces(children, child, links);
      }
    }
    parent.appendChild(children);
  }
}

export function endGluedUrls(input: string | TurndownRoot): string | TurndownRoot {
  let root: DomNode;
  let found: Array<[DomNode, UrlLink[]]>;
  if (typeof input === "string") {
    if (typeof DOMParser === "undefined" || !URL_HINT.test(input)) return input;
    const doc = new DOMParser().parseFromString(`<x-turndown id="turndown-root">${input}</x-turndown>`, "text/html");
    root = doc.getElementById("turndown-root") as unknown as DomNode;
    found = findUrlLinks(root);
    if (found.length === 0) return input;
  } else {
    const node = input as unknown as DomNode;
    if (node === null || typeof node !== "object" || !("firstChild" in node)) return input;
    found = findUrlLinks(node);
    if (found.length === 0) return input;
    root = node.cloneNode(true) as DomNode;
    if (root !== node) found = findUrlLinks(root);
  }
  wrapAll(found);
  return root as unknown as TurndownRoot;
}
