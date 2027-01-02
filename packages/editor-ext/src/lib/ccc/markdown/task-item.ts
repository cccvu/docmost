/**
 * CCC #145 — the Markdown body of a task item, built from Turndown's converted content. Fork-owned.
 *
 * Upstream's task-item rule printed the item's `textContent`, so links, inline code, marks and nested task items were
 * flattened into one plain line (`- [ ] see doc xchild`) and lost on every Markdown read, export and read-modify-write.
 * This uses the converted Markdown instead, normalized like upstream's `orderedListItem`: no leading or trailing
 * newlines, continuation lines indented two spaces under the marker.
 *
 * A task item's blocks sit in a `<div>`, not directly in the `<li>`, so Turndown's list rule surrounds a nested list
 * with blank lines (a "loose" list). The blank lines right before a nested list line are dropped so the item stays
 * tight (`- [ ] parent\n  - [x] child`), as a nested list in a plain item already is. Other blank lines (between two
 * paragraphs of one item) are kept, and nothing inside a fenced code block is touched.
 *
 * Nor is the blank line that ends an HTML block (#756): a `<details>` toggle is written as raw HTML lines
 * (`<details>`, `<summary>…</summary>`), and such a block runs until a blank line, so a list right after the summary
 * needs that blank line to be read as a list rather than as more raw HTML. A line starting with a tag opens a block
 * here and a blank line closes it; blank lines before a list line are kept when the last non-blank line was in one.
 *
 * CCC #1600 — a first paragraph the paragraph rule wrote as nothing (`wroteNothing`: blank, only hard breaks, or only
 * whitespace, marked or not) is written as an empty `<!---->`: without it the next block would sit on the marker's line
 * (`- [ ] $$`) and read back as the item's text, and an empty to-do (`- [ ]`) would not read back as a task item.
 * Anything that follows goes after a blank line, as after a written paragraph.
 *
 * CCC #1709 — a bullet or ordered list item whose first paragraph wrote nothing gets an empty `<span></span>` first line
 * (`withEmptyFirstParagraph`, called from upstream's `orderedListItem` rule): without one the next block sits on the
 * marker's line and CommonMark ends the item before it, and a list whose first item is empty (`- ` then a line break)
 * reads back as a paragraph. Not `<!---->`: at an item's start, without the to-do's `[ ]` before it, a comment opens an
 * HTML block, which gives the item no paragraph, so the block after it reads back outside the list.
 */
import { wroteNothing } from "./paragraph-markdown";

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const LIST_LINE_RE = /^(?:[-+*]|\d+[.)]) /;
const HTML_BLOCK_START_RE = /^\s*<\/?[A-Za-z]/;
/** An empty comment line: writes nothing on the page, but is a block of its own to the reader. */
export const EMPTY_COMMENT = "<!---->";
const EMPTY_ITEM_PARAGRAPH = "<span></span>";

const TEXT_NODE = 3;

/**
 * Whether the item's body starts with such a paragraph: a task item's content `<div>` (a direct child, found as
 * `summaryOf` does), any other item itself. Whitespace-only text before it is passed over; other text comes first.
 */
function startsWithEmptyParagraph(item: Element): boolean {
  const body =
    item.getAttribute("data-type") === "taskItem"
      ? Array.from(item.children).find((child) => child.nodeName === "DIV")
      : item;
  for (let child = body?.firstChild ?? null; child !== null; child = child.nextSibling) {
    if (child.nodeType === TEXT_NODE) {
      if (/\S/.test(child.nodeValue ?? "")) return false;
      continue;
    }
    return child.nodeName === "P" && wroteNothing(child);
  }
  return false;
}

/** A list item's converted content after an empty `<span></span>` first line when its first paragraph wrote nothing. */
export function withEmptyFirstParagraph(content: string, item: Element): string {
  if (!startsWithEmptyParagraph(item)) return content;
  return content ? `${EMPTY_ITEM_PARAGRAPH}\n\n${content}` : EMPTY_ITEM_PARAGRAPH;
}

export function taskItemMarkdown(content: string, item: Element): string {
  const lines = content.replace(/^\n+/, "").replace(/\n+$/, "").split("\n");
  const out: string[] = [];
  let fence: string | null = null;
  let inHtmlBlock = false;
  let lastNonBlankInHtml = false;
  for (const line of lines) {
    const run = FENCE_RE.exec(line)?.[1];
    if (fence) {
      if (run && run[0] === fence[0] && run.length >= fence.length && line.trim() === run) fence = null;
    } else if (run) {
      fence = run;
    } else if (line === "") {
      inHtmlBlock = false;
    } else {
      // CCC #1798: the comment line written before a nested list counts as the list
      if ((LIST_LINE_RE.test(line) || line === EMPTY_COMMENT) && !lastNonBlankInHtml) {
        while (out.length > 0 && out[out.length - 1] === "") out.pop();
      }
      if (HTML_BLOCK_START_RE.test(line)) inHtmlBlock = true;
      lastNonBlankInHtml = inHtmlBlock;
    }
    out.push(line);
  }
  const text = out.map((line, i) => (i === 0 || line === "" ? line : `  ${line}`)).join("\n");
  if (!startsWithEmptyParagraph(item)) return text;
  return text ? `${EMPTY_COMMENT}\n\n  ${text}` : EMPTY_COMMENT;
}
