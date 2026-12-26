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
 * One place is left alone:
 *  - a bare URL (`escapeOutsideUrls`): marked's GFM autolink takes the URL before strikethrough or the highlight reader
 *    can see it, and it does not unescape, so a `\~` there would land in the link text and the href
 *    (`/~smith` → `/%5C~smith`). The span is marked's own `url` match, up to the next space or `<`, so a trailing `~`
 *    its trim gives back to the text stays unescaped too: it is followed by a space, `<` or the end, so it cannot open a
 *    strike, and every `~` outside a URL is escaped, so nothing can open one for it to close.
 *    When such a URL comes back as a link whose text is its href, Turndown writes it bare; if the text after it starts
 *    with a non-space character (a `~` its trim gave back is one), the next export would glue that text, escapes
 *    included, onto the URL. `linkRule` writes that link as a `<…>` autolink instead, which ends at the `>`. It does
 *    the same for a bare URL holding a `*`: inside an italic or bold run, that `*` would close the run and cut the URL.
 * Link LABEL text is not a bare URL: marked never autolinks inside a label, so label text is escaped in full, URL-shaped
 * or not (`linkRule` tracks the labels being converted). A link Turndown writes bare (an `http(s)` or `file` URL as its
 * own text) is written as its href, not its label, so its text stays unescaped, as the stock rule does.
 * A toggle title is not Markdown at all: `summaryHtml` (details.ts) writes it as inline HTML.
 */
import { escapeHighlightOpeners } from "./highlight.marked";
import { outsideEdgeBreaks } from "./mark-edge-breaks";
import { headingMarkdown } from "./paragraph-markdown";

interface LinkRule {
  filter(node: Element, options: unknown): boolean;
  escapeContent?(node: Element): unknown;
  replacement(content: string, node: Element, options: unknown, previousNode?: unknown): string;
}

interface HeadingRule {
  filter: string[];
  replacement(content: string, node: Element, options: unknown): string;
}

interface EscapingTurndown {
  escape(text: string): string;
  addRule?(key: string, rule: LinkRule | HeadingRule): unknown;
  options?: { rules?: { inlineLink?: LinkRule; heading?: HeadingRule } };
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
 * copy: the editor-compat markdown-fidelity-literals spec pins marked's rule and checks the two agree.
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
 * Whether Turndown's link rule keeps the href, so the link is written as a Markdown link (`[label](href)` or the bare
 * href). Mirrors `filterLinkHref` in @joplin/turndown 4.0.82, which drops an empty or `javascript:` href and writes
 * the label as plain text.
 */
function keepsHref(node: Element): boolean {
  const href = node.getAttribute("href")?.trim() ?? "";
  return href !== "" && !href.toLowerCase().startsWith("javascript:");
}

/**
 * The link as the stock rule reads it, so that nothing it writes outside the label holds a raw backtick, which marked,
 * and the tag escape's code-span model (paragraph-markdown.ts), would pair with a later code span (CCC #1582): a
 * backtick in the href is written `%60`, as marked writes it on read-back anyway, and one in the title `` \` ``, with
 * the title's backslashes doubled so each backtick stays escaped. The stock rule reads only `getAttribute` and `title`.
 */
function withoutRawBackticks(node: Element): Element {
  const href = node.getAttribute("href") ?? "";
  const title = node.getAttribute("title") ?? "";
  if (!href.includes("`") && !title.includes("`")) return node;
  const safeHref = href.replace(/`/g, "%60");
  const safeTitle = title === href ? safeHref : title.includes("`") ? title.replace(/[\\`]/g, "\\$&") : title;
  const read = (name: string): string | null =>
    name === "href" ? safeHref : name === "title" ? safeTitle : node.getAttribute(name);
  return { getAttribute: read, title: safeTitle } as unknown as Element;
}

/**
 * Turndown's own link rule with four changes, in one rule (Turndown uses only the newest matching rule):
 *  - `inLabel()` is true while a link's label is converted, so its text gets the full escape. A link enters in
 *    `escapeContent` (called before its children) and leaves in `replacement` (right after) only if it entered; a link
 *    whose href is dropped never enters. Only a label the stock rule writes bare (as the href itself) stays unescaped,
 *    so a `mailto:` or `www.` label equal to its href is escaped.
 *  - A bare `http(s)` output equal to the trimmed href is written `<url>` when text follows directly, so the next read
 *    does not take that text into the URL, or when it holds a `*`, which would otherwise close an enclosing italic or
 *    bold run (`*https://x.org/a*b*`); other bare output is the text of a dropped href and never becomes `<…>`.
 *  - CCC #1581: a hard break at either edge of the label is written outside the link as `<br>` (the stock rule trims
 *    it away); a label holding only breaks is written as those breaks.
 *  - CCC #1582: the href and title are written with no raw backtick (`withoutRawBackticks`), so a URL label holding one
 *    is never written bare or as `<url>` but as `[label](href)`, its label escaped: it reads back with the same text
 *    and href as before. A dropped href's label is always escaped.
 * The state is per call, so per Turndown service.
 */
export function linkRule(inlineLink: LinkRule, options: unknown): { rule: LinkRule; inLabel(): boolean } {
  /** The links whose label is being converted; a link leaves only on a successful delete. */
  const open = new Set<Element>();
  /**
   * The stock rule writes the link bare: its href equals its text, the label is text nodes only, and that text gives
   * back the bare href. An element child that changes the converted content (`<em>`, `<strong>`) makes the stock rule
   * write `[…](…)`. One that does not (a `<span>`) still gets the full label escape: the stock rule then brackets the
   * link only if the escape changed the text, and otherwise writes the unchanged href bare.
   */
  const writtenBare = (node: Element): boolean => {
    const text = node.textContent ?? "";
    return (
      node.getAttribute("href") === text &&
      Array.from(node.childNodes).every((c) => c.nodeType === TEXT_NODE) &&
      inlineLink.replacement(text, withoutRawBackticks(node), options) === text.trim()
    );
  };
  const rule: LinkRule = {
    filter: (node, opts) => inlineLink.filter(node, opts),
    escapeContent: (node) => {
      if (!keepsHref(node)) return true;
      open.add(node);
      return !writtenBare(node);
    },
    replacement: (content, node, opts, previousNode) => {
      open.delete(node);
      const br = (opts as { br: string }).br;
      return outsideEdgeBreaks(content, br, (inner) => {
        const out = inlineLink.replacement(inner, withoutRawBackticks(node), opts, previousNode);
        const bare =
          HTTP_URL.test(out) &&
          out === node.getAttribute("href")?.trim() &&
          ANGLE_AUTOLINK.test(out) &&
          (out.includes("*") || gluesToNext(node));
        return bare ? `<${out}>` : out;
      });
    },
  };
  return { rule, inLabel: () => open.size > 0 };
}

/**
 * Installs the literal-text rules: wraps the service's text escape with the two literal escapes above (outside bare
 * URLs, or everywhere inside a link label), installs `linkRule` ahead of the stock link rule, and wraps the stock
 * heading rule so tag-like text split by a break in a heading stays text (`headingMarkdown`, CCC #1582). A rule added
 * here goes ahead of every stock rule, and no plugin adds a heading rule.
 */
export function installLiteralTextRules(service: EscapingTurndown): void {
  const base = service.escape.bind(service);
  const inlineLink = service.options?.rules?.inlineLink;
  const links = inlineLink && service.addRule ? linkRule(inlineLink, service.options) : undefined;
  const literal = (piece: string) => escapeTildes(escapeHighlightOpeners(piece));
  service.escape = (text: string) => (links?.inLabel() ? literal(base(text)) : escapeOutsideUrls(base(text), literal));
  if (links) service.addRule!("cccInlineLink", links.rule);
  const heading = service.options?.rules?.heading;
  if (heading && service.addRule) {
    service.addRule("cccHeading", {
      filter: heading.filter,
      replacement: (content, node, options) =>
        heading.replacement(headingMarkdown(content, node as HTMLElement), node, options),
    });
  }
}
