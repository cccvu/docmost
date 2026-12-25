/**
 * CCC #756 — convert a `<details>` toggle's children once. Fork-owned; used by the `preserveDetail` rule in
 * markdown/utils/turndown.utils.ts.
 *
 * Turndown converts an element's children before it calls the element's rule, so the rule's `content` argument
 * already holds them. Upstream's rule ignored it and converted every child again, a nested toggle included, whose rule
 * did the same: the work doubled with each nesting level. The rule now uses `content`. The summary is written by the
 * rule itself (`summaryHtml` below), so the summary rule leaves it out of `content`.
 */

import { isAllowedUri } from "@tiptap/extension-link";
import { escapeHtmlText } from "./literal-escape";

interface TurndownRule {
  filter(node: Element): boolean;
  replacement(content: string, node: Element): string;
}

/** A `<summary>` that is a direct child of a `<details>` adds nothing to its parent's converted content. */
export const detailsSummaryRule: TurndownRule = {
  filter: (node) => node.nodeName === "SUMMARY" && node.parentNode?.nodeName === "DETAILS",
  replacement: () => "",
};

/**
 * The toggle's body Markdown from Turndown's converted content (the summary left out by the rule above), trimmed the
 * way Turndown trims a whole conversion. For the editor's shape (one `detailsContent` child) this is byte-identical to
 * converting that child on its own, as upstream did. Several direct children are now joined with Turndown's own block
 * separators rather than glued together.
 */
export function detailsContentMarkdown(content: string): string {
  return content.replace(/^[\t\r\n]+/, "").replace(/[\t\r\n\s]+$/, "");
}

/** The tag each inline mark element is written as, with no attributes. A `<b>` is bold whatever its style. */
const MARK_TAGS = new Map(
  Object.entries({
    STRONG: "strong", B: "strong", EM: "em", I: "em", S: "s", DEL: "s", STRIKE: "s",
    MARK: "mark", SUB: "sub", SUP: "sup",
  }),
);

/** Elements outside the schema's summary content whose text is kept apart from its neighbours'. */
const BLOCK = new Set(
  ("ADDRESS ARTICLE ASIDE BLOCKQUOTE DD DETAILS DIV DL DT FIGCAPTION FIGURE FOOTER H1 H2 H3 H4 H5 H6 HEADER HR LI " +
    "MAIN NAV OL P PRE SECTION SUMMARY TABLE TBODY TD TFOOT TH THEAD TR UL").split(" "),
);

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const CDATA_SECTION_NODE = 4;

/** Text for an HTML text context, with each run of HTML whitespace as one space: never a line break. */
const htmlText = (text: string): string => escapeHtmlText(text.replace(/[ \t\n\r\f]+/g, " "));

const ATTRIBUTE_REFS: Record<string, string> = {
  "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;", "\n": "&#10;", "\r": "&#13;",
};

/** A value for a double-quoted HTML attribute that reads back exactly, line breaks included, on one line. */
const htmlAttribute = (value: string): string => value.replace(/[&"<>\n\r]/g, (ch) => ATTRIBUTE_REFS[ch]);

function inlineHtml(node: Node): string {
  if (node.nodeType === TEXT_NODE || node.nodeType === CDATA_SECTION_NODE) return htmlText(node.nodeValue ?? "");
  if (node.nodeType !== ELEMENT_NODE) return "";
  const el = node as Element;
  const name = el.nodeName;
  if (name === "BR") return "<br>";
  // A code span holds text only (the code mark excludes every other mark).
  if (name === "CODE") return `<code>${htmlText(el.textContent ?? "")}</code>`;
  // Inline math stays `$…$` text: the math node reads its source from innerHTML, so it would grow each round trip.
  if (name === "SPAN" && el.getAttribute("data-type") === "mathInline") return htmlText(`$${el.textContent ?? ""}$`);
  const children = Array.from(el.childNodes, inlineHtml).join("");
  const tag = MARK_TAGS.get(name);
  if (tag) return `<${tag}>${children}</${tag}>`;
  if (name === "A") {
    // The Link mark's own read-back check: it must follow the Link extension's `protocols` if one is ever set.
    const href = el.getAttribute("href");
    if (!href || !isAllowedUri(href)) return children;
    const title = el.getAttribute("title");
    return `<a href="${htmlAttribute(href)}"${title ? ` title="${htmlAttribute(title)}"` : ""}>${children}</a>`;
  }
  return BLOCK.has(name) ? ` ${children} ` : children;
}

/**
 * CCC #1415 — a toggle title as inline HTML. The title sits inside a raw `<summary>` HTML block, which Markdown
 * readers pass through without reading Markdown in it, so its marks are written as HTML tags. The output is built,
 * never copied: text and attribute values are character-escaped, the only tags are the bare mark tags above, `<br>`
 * and an `<a>` with an allowed href and a title, and anything else (underline, styles, images, scripts) gives its text
 * only. It holds no line break, so the HTML block cannot end inside it.
 */
export function summaryHtml(summary: Element): string {
  return Array.from(summary.childNodes, inlineHtml).join("").replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, "");
}
