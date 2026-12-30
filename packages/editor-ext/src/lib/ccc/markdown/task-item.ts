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
 * CCC #1600 — given the item, a first paragraph that writes nothing (Turndown's blank paragraph, or one holding only
 * hard breaks or whitespace, which the paragraph rule drops) is written as an empty `<!---->`: without it the next
 * block would sit on the marker's line (`- [ ] $$`) and read back as the item's text, and an empty to-do (`- [ ]`)
 * would not read back as a task item. Anything that follows goes after a blank line, as after a written paragraph.
 */
import type { TurndownDomNode } from "./turndown-node";

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const LIST_LINE_RE = /^(?:[-+*]|\d+[.)]) /;
const HTML_BLOCK_START_RE = /^\s*<\/?[A-Za-z]/;
const EMPTY_FIRST_PARAGRAPH = "<!---->";
const TEXT_NODE = 3;

/** Whether the paragraph writes nothing: blank to Turndown, or only hard breaks and whitespace. */
function writesNothing(paragraph: Element): boolean {
  if ((paragraph as unknown as TurndownDomNode).isBlank) return true;
  return Array.from(paragraph.childNodes).every(
    (child) =>
      child.nodeName === "BR" || (child.nodeType === TEXT_NODE && /^\s*$/.test(child.nodeValue ?? "")),
  );
}

/** Whether the item's content `<div>` (a direct child, found as `summaryOf` does) starts with such a paragraph. */
function startsWithEmptyParagraph(item: Element): boolean {
  const body = Array.from(item.children).find((child) => child.nodeName === "DIV");
  const first = body?.firstElementChild;
  return first?.nodeName === "P" && writesNothing(first);
}

export function taskItemMarkdown(content: string, item?: Element): string {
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
      if (LIST_LINE_RE.test(line) && !lastNonBlankInHtml) {
        while (out.length > 0 && out[out.length - 1] === "") out.pop();
      }
      if (HTML_BLOCK_START_RE.test(line)) inHtmlBlock = true;
      lastNonBlankInHtml = inHtmlBlock;
    }
    out.push(line);
  }
  const text = out.map((line, i) => (i === 0 || line === "" ? line : `  ${line}`)).join("\n");
  if (!item || !startsWithEmptyParagraph(item)) return text;
  return text ? `${EMPTY_FIRST_PARAGRAPH}\n\n  ${text}` : EMPTY_FIRST_PARAGRAPH;
}
