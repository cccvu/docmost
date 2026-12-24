/**
 * CCC #756 — keep literal `==` and `~` literal on a Markdown read-then-write. Fork-owned; installed in
 * markdown/utils/turndown.utils.ts.
 *
 * Turndown escapes Markdown syntax in each text node (`service.escape`), but its own list escapes `=` only at the start
 * of a node and `~` only as a line-start fence (`~~~`). Two readers then turn literal text into marks:
 *  - the #145 highlight reader reads a mid-line `==x==` as a highlight (`escapeHighlightOpeners`, which shares its
 *    rule with that reader in highlight.marked.ts, so the writer escapes exactly what the reader could open);
 *  - marked's GFM strikethrough reads both `~x~` and `~~x~~`, with flanking rules of its own, so every unescaped `~`
 *    in text is escaped (`\~` is a plain CommonMark escape and always reads back as `~`).
 * Both run after Turndown's own escape and skip a character already escaped by it (an odd number of backslashes
 * before it), so nothing gains a second backslash. Code is never escaped (Turndown skips code text nodes).
 *
 * Two places are left alone:
 *  - a bare URL (`escapeOutsideUrls`): marked's GFM autolink takes the URL before strikethrough or the highlight reader
 *    can see it, and it does not unescape, so a `\~` there would land in the link text and the href
 *    (`/~smith` → `/%5C~smith`). The span is marked's own `url` match, up to the next space or `<`, so a trailing `~`
 *    its trim gives back to the text stays unescaped too: it is followed by a space, `<` or the end, so it cannot open a
 *    strike, and every `~` outside a URL is escaped, so nothing can open one for it to close. Residual: link LABEL text
 *    shaped like a URL is also left alone (the escape sees no parent), as before #756.
 *    When such a URL comes back as a link whose text is its href, Turndown writes it bare; if the text after it starts
 *    with a non-space character (a `~` its trim gave back is one), the next export would glue that text, escapes
 *    included, onto the URL. `bareLinkBoundary` writes that link as a `<…>` autolink instead, which ends at the `>`.
 *  - a toggle title (`withoutTextEscapes`): it is written inside a raw `<summary>` HTML block, which marked passes
 *    through without reading marks or unescaping, so ANY Markdown escape there, Turndown's own included, would add
 *    backslashes on every round trip. The HTML parser that reads it back decodes character references instead, so
 *    its text is written with `&`, `<` and `>` as references, and so is any other `<` or `>` in it (a code span's
 *    text): raw HTML in a toggle title stays text.
 */
import { escapeHighlightOpeners } from "./highlight.marked";

interface LinkRule {
  filter(node: Element, options: unknown): boolean;
  escapeContent?(node: Element): unknown;
  replacement(content: string, node: Element, options: unknown): string;
}

interface EscapingTurndown {
  escape(text: string): string;
  addRule?(key: string, rule: LinkRule): unknown;
  options?: { rules?: { inlineLink?: LinkRule } };
}

/** Escapes every `~` that is not already escaped. Linear: one pass. */
export function escapeTildes(text: string): string {
  if (!text.includes("~")) return text;
  let out = "";
  let backslashes = 0;
  for (const ch of text) {
    if (ch === "~" && backslashes % 2 === 0) out += "\\";
    backslashes = ch === "\\" ? backslashes + 1 : 0;
    out += ch;
  }
  return out;
}

/**
 * marked 17's GFM `url` rule (its start, then the whole match from there), before the trailing-punctuation trim. A hand
 * copy: the editor-compat markdown-fidelity spec pins marked's rule and checks the two agree.
 */
export const URL_START = /(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\/|www\./g;
export const URL_AT = /(?:(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\/|www\.)(?:[a-zA-Z0-9-]+\.?)+[^\s<]*/y;

/**
 * Applies `escape` to the text between bare URLs and keeps each URL verbatim. Both escapes look only backwards, and a
 * URL span ends at a space, `<` or the end, so escaping the pieces equals escaping the whole outside the URLs. Linear.
 */
export function escapeOutsideUrls(text: string, escape: (piece: string) => string): string {
  let out = "";
  let from = 0;
  URL_START.lastIndex = 0;
  for (let start = URL_START.exec(text); start !== null; start = URL_START.exec(text)) {
    URL_AT.lastIndex = start.index;
    const url = URL_AT.exec(text);
    if (url === null) continue; // not a URL to marked either: plain text, escaped with the rest
    out += escape(text.slice(from, start.index)) + url[0];
    from = start.index + url[0].length;
    URL_START.lastIndex = from;
  }
  return from === 0 ? escape(text) : out + escape(text.slice(from));
}

const suspended = new WeakSet<object>();

/** What marked reads as a `<…>` autolink: a scheme, then no space, control character, `<` or `>`. */
const ANGLE_AUTOLINK = /^[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s\x00-\x1f<>]*$/;

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
const CDATA_SECTION_NODE = 4;

/**
 * The first character of `node.textContent`, read by walking to the first non-empty text node instead of building
 * the whole subtree's text.
 */
function firstTextChar(node: Node): string {
  if (node.nodeType !== ELEMENT_NODE) return (node.nodeValue ?? "").charAt(0);
  let at: Node | null = node.firstChild;
  while (at !== null) {
    if ((at.nodeType === TEXT_NODE || at.nodeType === CDATA_SECTION_NODE) && at.nodeValue) return at.nodeValue.charAt(0);
    if (at.nodeType === ELEMENT_NODE && at.firstChild !== null) {
      at = at.firstChild;
      continue;
    }
    while (at !== node && at.nextSibling === null) at = at.parentNode!;
    if (at === node) return "";
    at = at.nextSibling;
  }
  return "";
}

/** Whether the node after a link starts with text that a bare URL would take in (anything but a space). */
function gluesToNext(node: Element): boolean {
  const next = node.nextSibling;
  if (!next) return false;
  const first = firstTextChar(next);
  return first !== "" && !/^\s/.test(first);
}

/** A bare `http(s)` URL: the only output Turndown writes bare for a link (a linkified URL), and so the only one wrapped. */
const HTTP_URL = /^https?:\/\//;

/**
 * Turndown's own link rule, except that a link it would write as a bare URL is written `<url>` when text follows it
 * directly. Without this, the URL would take in that text on the next read (`https://x.com/` + `\~` reads back as the
 * href `https://x.com/%5C`). Only an `http(s)` output equal to the trimmed href is wrapped: any other bare output is
 * link text Turndown kept after dropping the href (a `javascript:` one), which must stay text, never become a `<…>`
 * autolink. The rule's filter, content escaping and output are the stock rule's otherwise.
 */
export function bareLinkBoundary(inlineLink: LinkRule): LinkRule {
  return {
    filter: (node, options) => inlineLink.filter(node, options) && !!node.getAttribute("href") && gluesToNext(node),
    escapeContent: inlineLink.escapeContent && ((node) => inlineLink.escapeContent!(node)),
    replacement: (content, node, options) => {
      const out = inlineLink.replacement(content, node, options);
      const bare = HTTP_URL.test(out) && out === node.getAttribute("href")?.trim() && ANGLE_AUTOLINK.test(out);
      return bare ? `<${out}>` : out;
    },
  };
}

/** Text as an HTML parser reads it back: `&`, `<` and `>` as character references. */
export function escapeHtmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Every `<` and `>` as a character reference, except the bare `<sub>`, `<sup>` and `<ins>` tags (open and close) that
 * Turndown writes for those marks: they carry no attributes, and they read back as the same marks.
 */
const RULE_ANGLE = /<(\/?(?:sub|sup|ins))>|[<>]/g;

/**
 * Installs the literal-text rules: wraps the service's text escape with the two literal escapes above, outside bare
 * URLs (and swaps every text escape for `escapeHtmlText` inside `withoutTextEscapes`), and installs `bareLinkBoundary`
 * ahead of the stock link rule (Turndown tries rules added later first).
 */
export function installLiteralTextRules(service: EscapingTurndown): void {
  const base = service.escape.bind(service);
  service.escape = (text: string) => {
    if (suspended.has(service)) return escapeHtmlText(text);
    return escapeOutsideUrls(base(text), (piece) => escapeTildes(escapeHighlightOpeners(piece)));
  };
  const inlineLink = service.options?.rules?.inlineLink;
  if (inlineLink && service.addRule) service.addRule("cccBareLinkBoundary", bareLinkBoundary(inlineLink));
}

/**
 * Runs `convert` for a raw-HTML context, which marked never unescapes and an HTML parser reads back: no Markdown text
 * escape applies (Turndown's own or the two literal ones); text is written through `escapeHtmlText` instead, so
 * Turndown's own `<…>` → `&lt;…&gt;` encoding finds nothing left to encode. A `<` or `>` that a rule writes from
 * unescaped text (a code span, a link title, an image alt, a `<…>` autolink) is then encoded in the output, so the
 * result holds no element but the bare `<sub>`/`<sup>`/`<ins>` tags.
 */
export function withoutTextEscapes(service: object, convert: () => string): string {
  if (suspended.has(service)) return convert();
  suspended.add(service);
  let out: string;
  try {
    out = convert();
  } finally {
    suspended.delete(service);
  }
  return out.replace(RULE_ANGLE, (angle, tag: string | undefined) => (tag ? angle : angle === "<" ? "&lt;" : "&gt;"));
}
