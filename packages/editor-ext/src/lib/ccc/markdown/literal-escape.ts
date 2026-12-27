/**
 * CCC #756, #1587, #1588, #1589, #1591, #1594 — text written so a Markdown read-back gives it back unchanged. Fork-owned; installed in
 * markdown/utils/turndown.utils.ts.
 *
 * Turndown escapes Markdown syntax in each text node (`service.escape`, which this module wraps), then writes a `<…>`
 * pair as `&lt;…&gt;`. The wrapper adds to the escape's output, in one linear pass per node:
 *  - literal `==` and `~`: its own list escapes `=` only at the start of a node and `~` only as a line-start fence
 *    (`~~~`), while the #145 highlight reader reads a mid-line `==x==` (`escapeHighlightOpeners`, which shares its rule
 *    with that reader in highlight.marked.ts) and marked's GFM strikethrough reads both `~x~` and `~~x~~`, so every
 *    unescaped `~` is escaped. Both skip a character already escaped (an odd number of backslashes before it);
 *  - markup (`escapeMarkup`): every `<` is written `&lt;`, so no text opens inline HTML, an autolink or an HTML block,
 *    whatever splits it (a mark, code, a link, a break); a `>` Turndown's pair step would have closed is written `&gt;`,
 *    as before, and any other `>` stays. With no raw `<` left, Turndown's pair step (quadratic on many unclosed `<`)
 *    finds nothing. A `&` that starts a character reference (marked's pattern) is written `\&`, or `&amp;` in a bare URL,
 *    where a backslash would stay literal: marked would otherwise decode it (`&lt;` read back as `<`).
 *  - a node-start ordered list marker with `)` (`1) a`): Turndown escapes only `1. a`.
 * Code is never escaped (Turndown skips code text nodes).
 *
 * A bare URL (`bareUrlSpans`) keeps its `==`, `~` and other characters: marked's GFM autolink takes the URL before
 * strikethrough or the highlight reader can see it, and it does not unescape, so a `\~` there would land in the link
 * text and the href (`/~smith` → `/%5C~smith`). The span is marked's own `url` match, up to the next space or `<`, so a
 * trailing `~` its trim gives back to the text stays unescaped too: it is followed by a space, `<` or the end, so it
 * cannot open a strike, and every `~` outside a URL is escaped, so nothing can open one for it to close.
 * When such a URL comes back as a link whose text is its href, Turndown writes it bare; if the text after it starts with
 * a non-space character (a `~` its trim gave back is one), the next export would glue that text, escapes included, onto
 * the URL. `linkRule` writes that link as a `<…>` autolink instead, which ends at the `>`. It does the same for a bare URL
 * holding a `*`: inside an italic or bold run, that `*` would close the run and cut the URL.
 * A bare URL in text glued to an escaped `<` or to inline code would take it in on read-back: the url-ends.ts pre-pass
 * marks it, and `urlEndRule` ends it.
 * Link LABEL text is not a bare URL: marked never autolinks inside a label, so label text is escaped in full, URL-shaped
 * or not (`escapeLabel`; `linkRule` tracks the labels being converted). A link Turndown writes bare (an `http(s)` or
 * `file` URL as its own text) is written as its href, not its label, so its text stays unescaped, as the stock rule does.
 * A toggle title is not Markdown at all: `summaryHtml` (details.ts) writes it as inline HTML.
 */
import * as Turndown from "@joplin/turndown";
import { escapeHighlightOpeners } from "./highlight.marked";
import { outsideEdgeBreaks } from "./mark-edge-breaks";
import { type HeadingRule, headingRule } from "./paragraph-markdown";

interface LinkRule {
  filter(node: Element, options: unknown): boolean;
  escapeContent?(node: Element): unknown;
  replacement(content: string, node: Element, options: unknown, previousNode?: unknown): string;
}

interface EscapingTurndown {
  escape(text: string): string;
  addRule?(key: string, rule: LinkRule | HeadingRule): unknown;
  options?: { rules?: { inlineLink?: LinkRule; heading?: HeadingRule } };
}

// CJS/ESM interop, as in turndown.utils.ts. Turndown's own escape reads no instance state.
const TurndownService = ((Turndown as unknown as { default?: unknown }).default ?? Turndown) as {
  prototype: { escape(text: string): string };
};
const stockEscape = (text: string): string => TurndownService.prototype.escape(text);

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

/** The bare URLs of `text`, as `[start, end)` offset pairs in order. Linear. */
export function bareUrlSpans(text: string): number[] {
  const spans: number[] = [];
  URL_START.lastIndex = 0;
  for (let start = URL_START.exec(text); start !== null; start = URL_START.exec(text)) {
    URL_AT.lastIndex = start.index;
    const url = URL_AT.exec(text);
    if (url === null) continue; // not a URL to marked either: plain text, escaped with the rest
    spans.push(start.index, start.index + url[0].length);
    URL_START.lastIndex = start.index + url[0].length;
  }
  return spans;
}

/**
 * marked 17's character reference after a `&` (its `escape` helpers' pattern, ASCII `\w`). `\w+;` backtracks only over
 * the word run after one `&`, which ends at the next non-word character, so the runs tried stay disjoint: linear.
 */
export const CHAR_REF_BODY = "(?:#\\d{1,7}|#[Xx][0-9a-fA-F]{1,6}|\\w+);";
const CHAR_REF = new RegExp(`&${CHAR_REF_BODY}`, "y");
const startsCharRef = (text: string, at: number): boolean => {
  CHAR_REF.lastIndex = at;
  return CHAR_REF.test(text);
};

/**
 * Writes text markup-free, left to right in one pass:
 *  - every `<` as `&lt;`;
 *  - a `>` as `&gt;` where Turndown's pair step (`/<(.+?)>/g`, with `[\s\S]` for `.`) would close a pair: the first
 *    `>` at least 2 characters after the first `<` not yet in a pair. Any other `>` stays: it opens nothing;
 *  - a `&` that starts a character reference as `\&`, or as `&amp;` inside `urls` (`[start, end)` pairs in order).
 * Turndown already doubled every backslash, so no `&` here is backslash-escaped.
 */
export function escapeMarkup(text: string, urls: readonly number[] = []): string {
  let out = "";
  let from = 0;
  let open = -1;
  let u = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    let written: string | undefined;
    if (ch === 60 /* < */) {
      if (open < 0) open = i;
      written = "&lt;";
    } else if (ch === 62 /* > */) {
      if (open >= 0 && i >= open + 2) {
        open = -1;
        written = "&gt;";
      }
    } else if (ch === 38 /* & */ && startsCharRef(text, i)) {
      while (u < urls.length && urls[u + 1] <= i) u += 2;
      written = u < urls.length && urls[u] <= i ? "&amp;" : "\\&";
    }
    if (written !== undefined) {
      out += text.slice(from, i) + written;
      from = i + 1;
    }
  }
  return from === 0 ? text : out + text.slice(from);
}

const literal = (piece: string): string => escapeTildes(escapeHighlightOpeners(piece));

/**
 * A text node that starts like an ordered list marker with `)` (`1) a`) gets its `)` escaped, as Turndown's own escape
 * does for `1. a`: a node start can be a line start, where marked would read a list item.
 */
export const escapeParenListMarker = (escaped: string): string => escaped.replace(/^(\d+)\)(?=[ \t]|$)/, "$1\\)");

/**
 * Text after Turndown's escape: the literal escapes outside bare URLs, then `escapeMarkup` over the whole node (a pair
 * may span a URL). The literal escapes look only backwards, and a URL span ends at a space, `<` or the end, so escaping
 * the pieces equals escaping the whole outside the URLs.
 */
function escapeEscapedText(escapedText: string): string {
  const escaped = escapeParenListMarker(escapedText);
  const spans = bareUrlSpans(escaped);
  if (spans.length === 0) return escapeMarkup(literal(escaped));
  let out = "";
  const urls: number[] = [];
  let from = 0;
  for (let k = 0; k < spans.length; k += 2) {
    out += literal(escaped.slice(from, spans[k]));
    urls.push(out.length);
    out += escaped.slice(spans[k], spans[k + 1]);
    urls.push(out.length);
    from = spans[k + 1];
  }
  return escapeMarkup(out + literal(escaped.slice(from)), urls);
}

/**
 * `escapeLabel` after Turndown's escape. marked unescapes `\[` and `\]` in a label or alt before it reads the content,
 * so a `](` would form a nested link or image there: its `(` is escaped too (CCC #1594).
 */
const escapeEscapedLabel = (escaped: string): string =>
  escapeMarkup(literal(escaped)).replace(/\\\]\(/g, "\\]\\(");

/**
 * Text where marked never autolinks, escaped in full: Turndown's escape, the literal escapes, `escapeMarkup` and `](`.
 * Used for a link label or image alt, and for math (math-inline-source.ts, math-block-source.ts), whose reader undoes a
 * backslash before ASCII punctuation and `&lt;`/`&gt;`.
 */
export function escapeLabel(text: string): string {
  return escapeEscapedLabel(stockEscape(text));
}

/** In a title: `\`, `"`, a backtick, a line ending, or a character reference's `&`. */
const TITLE_SPECIAL = new RegExp(`[\\\\"\`\\r\\n]|&(?=${CHAR_REF_BODY})`, "g");
const TITLE_WRITTEN: Record<string, string> = { "&": "&amp;", "\n": "&#10;", "\r": "&#13;" };

/**
 * A link or image title for a `"…"` title: `\`, `"` and a backtick backslash-escaped (a raw backtick would pair with a
 * later code span, CCC #1582), a character reference's `&` as `&amp;`, and a line ending as a character reference (a
 * raw one ends a heading line, and a blank line ends the paragraph, leaving the rest of the title as raw Markdown), so
 * the title reads back as written.
 */
export function escapeLinkTitle(title: string): string {
  return title.replace(TITLE_SPECIAL, (m) => TITLE_WRITTEN[m] ?? `\\${m}`);
}

/** In a destination: a backtick, `<`, a backslash, or a character reference's `&`. */
const DESTINATION_SPECIAL = new RegExp(`[\`<\\\\]|&(?=${CHAR_REF_BODY})`, "g");
const DESTINATION_WRITTEN: Record<string, string> = { "`": "%60", "<": "%3C", "\\": "&#92;", "&": "&amp;" };

/**
 * A link or image destination that reads back as the same href: a backtick as `%60` (marked writes it so on read-back
 * anyway, and a raw one would pair with a later code span), `<` as `%3C` (marked's `encodeURI` writes that too, and a
 * raw one could open an autolink or a tag), a backslash as `&#92;` (a raw one escapes the next character, and `\\` or
 * `%5C` reads back as `%5C`), and a character reference's `&` as `&amp;`.
 */
export function safeDestination(href: string): string {
  return href.replace(DESTINATION_SPECIAL, (m) => DESTINATION_WRITTEN[m]);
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
 * The href as Turndown's link rule writes it, `''` when it drops it: `filterLinkHref` in @joplin/turndown 4.0.82, which
 * drops an empty or `javascript:` href and writes the label as plain text. Also used for a video's or iframe's source
 * (media-markdown.ts).
 */
export function stockHref(href: string): string {
  const trimmed = href.trim();
  if (trimmed.toLowerCase().startsWith("javascript:")) return "";
  return encodeHref(trimmed);
}

/** `filterLinkHref`'s encoding of a kept href: a space, newline, tab and parens percent-encoded. */
export const encodeHref = (href: string): string =>
  href.replace(/ /g, "%20").replace(/\n/g, "%0A").replace(/\t/g, "%09").replace(/\(/g, "%28").replace(/\)/g, "%29");

/** Whether Turndown's link rule keeps the href, so the link is written as a Markdown link (`[label](href)` or the bare href). */
const keepsHref = (node: Element): boolean => stockHref(node.getAttribute("href") ?? "") !== "";

/**
 * Turndown's link rule, with its href through `safeDestination` and its title through `escapeLinkTitle` (CCC #1582,
 * #1594): the stock rule writes the title raw, so it gets none here and the escaped title is added to its output. The
 * stock rule writes a title only when it differs from the href, and reads only `getAttribute` and `title`.
 */
function writeLink(
  inlineLink: LinkRule,
  content: string,
  node: Element,
  options: unknown,
  previousNode?: unknown,
): string {
  const href = node.getAttribute("href") ?? "";
  const title = node.getAttribute("title") ?? "";
  const safeHref = safeDestination(href);
  const safe =
    safeHref === href && title === ""
      ? node
      : ({
          getAttribute: (name: string) => (name === "href" ? safeHref : name === "title" ? "" : node.getAttribute(name)),
          title: "",
        } as unknown as Element);
  const out = inlineLink.replacement(content, safe, options, previousNode);
  if (title === "" || !keepsHref(node) || title === stockHref(href)) return out;
  const written = ` "${escapeLinkTitle(title)}"`;
  // A bracketed link ends with its `)`; a bare href never does (Turndown writes `)` in it as `%29`).
  return out.endsWith(")") ? `${out.slice(0, -1)}${written})` : `[${out}](${out}${written})`;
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
 *  - CCC #1582, #1589, #1594: the href and title are written by `writeLink`, so a URL label whose href it changes
 *    (a backtick, `<`, a backslash or a character reference) is never written bare or as `<url>` but as `[label](href)`, its label
 *    escaped: it reads back with the same text and href as before. A dropped href's label is always escaped.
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
      writeLink(inlineLink, text, node, options) === text.trim()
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
        const out = writeLink(inlineLink, inner, node, opts, previousNode);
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

/** The attribute `endGluedUrls` (url-ends.ts) marks a glued bare URL's span with. */
export const URL_END = "data-ccc-url-end";

/** A scheme a `<…>` autolink keeps as the bare URL does: a bare `www.` URL reads back with `http://` added. */
const URL_SCHEME = /^(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\//;
/**
 * What marked's GFM trim (`_backpedal`) may give back to the text: a `(` or `)` (it keeps only balanced ones), or a
 * final `?!.,:;*_'"~`. It trims a `&` only before a final `;`.
 */
const TRIMMABLE = /[()]|[?!.,:;*_'"~]$/;

/** Whether `text` is one whole bare URL. */
function isBareUrl(text: string): boolean {
  URL_AT.lastIndex = 0;
  return URL_AT.exec(text)?.[0].length === text.length;
}

/**
 * CCC #1587, #1591 — a bare URL that `endGluedUrls` (url-ends.ts) found glued to an escaped `<` or to inline code,
 * ended before it. It is written as a `<url>` autolink (its raw text, a character reference's `&` as `&amp;`) when
 * marked reads that back with the bare URL's own extent and href; otherwise as the escaped URL followed by an empty
 * comment `<!---->`, which ends it, adds no text and leaves marked's own trim as it was. Only a span whose one child is
 * text holding one whole bare URL matches, so other input carrying the attribute is written as before.
 */
export const urlEndRule = {
  filter: (node: Element): boolean =>
    node.nodeName === "SPAN" &&
    node.hasAttribute(URL_END) &&
    node.childNodes.length === 1 &&
    node.firstChild!.nodeType === TEXT_NODE &&
    isBareUrl(node.firstChild!.nodeValue ?? ""),
  replacement: (content: string, node: Element): string => {
    const url = node.textContent ?? "";
    const angle = URL_SCHEME.test(url) && ANGLE_AUTOLINK.test(url) && !url.includes("`") && !TRIMMABLE.test(url);
    return angle ? `<${escapeMarkup(url, [0, url.length])}>` : `${content}<!---->`;
  },
};

/**
 * Installs the literal-text rules: wraps the service's text escape (`escapeLabel`'s steps inside a link label, and
 * outside bare URLs elsewhere), installs `linkRule` ahead of the stock link rule, `urlEndRule` (CCC #1587, #1591), and
 * the heading rule of paragraph-markdown.ts (`headingRule`, CCC #1582). A rule added here goes ahead of every stock
 * rule, and no plugin adds a heading rule or a rule for a plain `<span>`.
 */
export function installLiteralTextRules(service: EscapingTurndown): void {
  const base = service.escape.bind(service);
  const inlineLink = service.options?.rules?.inlineLink;
  const links = inlineLink && service.addRule ? linkRule(inlineLink, service.options) : undefined;
  service.escape = (text: string) =>
    links?.inLabel() ? escapeEscapedLabel(base(text)) : escapeEscapedText(base(text));
  if (links) service.addRule!("cccInlineLink", links.rule);
  service.addRule?.("cccUrlEnd", urlEndRule);
  const heading = service.options?.rules?.heading;
  if (heading && service.addRule) service.addRule("cccHeading", headingRule(heading));
}
