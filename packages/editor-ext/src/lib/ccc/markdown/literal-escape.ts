/**
 * CCC #756, #1587, #1588, #1589, #1591, #1594, #1620, #1660 — text written so a Markdown read-back gives it back
 * unchanged. Fork-owned; installed in markdown/utils/turndown.utils.ts.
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
 *    where a backslash would stay literal: marked would otherwise decode it (`&lt;` read back as `<`). In a bare URL,
 *    which marked writes as an unescaped href, so is any `&` an href decodes (`&copy/`, `&#169`; CCC #1620).
 *  - a node-start ordered list marker with `)` (`1) a`): Turndown escapes only `1. a`;
 *  - a `_` that could open emphasis and Turndown's escape missed (`escapeSkippedUnderscores`, `escapeUnderscoreRuns`):
 *    its pattern skips the next `_` in `__` or `_(_`, and a `_` at the end of a node (#1660).
 *  - a third `:` in a row (`escapeColonRuns`, #1713): the callout reader cuts a paragraph at `:::type` anywhere in it and
 *    closes at the next `:::`. Titles and destinations escape it too (`&#58;` in a destination); a bare URL holding
 *    one is made a link (url-ends.ts).
 * Code is never escaped (Turndown skips code text nodes).
 *
 * A bare URL (`bareUrlSpans`) keeps its `==`, `~` and other characters: marked's GFM autolink takes the URL before
 * strikethrough or the highlight reader can see it, and it does not unescape, so a `\~` there would land in the link
 * text and the href (`/~smith` → `/%5C~smith`). The span is marked's own `url` match, up to the next space or `<`, so a
 * trailing `~` its trim gives back to the text stays unescaped too: it is followed by a space, `<` or the end, so it
 * cannot open a strike, and every `~` outside a URL is escaped, so nothing can open one for it to close.
 * When such a URL comes back as a link whose text is its href, Turndown writes it bare; if what follows it in its block
 * starts with a non-space character (`gluedAfter`: a `~` its trim gave back is one), the next export would glue that
 * text, escapes included, onto the URL. `linkRule` writes that link as a `<…>` autolink instead, which ends at the `>`.
 * It does the same for a bare URL holding a `*` (inside an italic or bold run, that `*` would close the run and cut the
 * URL) or a parenthesis (Turndown would bracket it with `%28`/`%29` in the href).
 * A bare URL in text that would not read back as written (glued to what follows, or holding a character the escape
 * changes) is made a link by the url-ends.ts pre-pass, and `linkRule` writes that link (CCC #1620); a glued one over
 * the pass's `MAX_URL` is ended by `urlEndRule` instead.
 * Link LABEL text is not a bare URL: marked never autolinks inside a label, so label text is escaped in full, URL-shaped
 * or not (`escapeLabel`; `linkRule` tracks the labels being converted). A link Turndown writes bare (an `http(s)` or
 * `file` URL as its own text) is written as its href, not its label, so its text stays unescaped, as the stock rule does.
 * A toggle title is not Markdown at all: `summaryHtml` (details.ts) writes it as inline HTML.
 */
import * as Turndown from "@joplin/turndown";
import { escapeHighlightOpeners } from "./highlight.marked";
import { outsideEdgeBreaks, writesEdge } from "./mark-edge-breaks";
import { type HeadingRule, headingRule } from "./paragraph-markdown";
import { type TurndownDomNode, adjacentLeaf, isBlockNode } from "./turndown-node";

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
export const stockEscape = (text: string): string => TurndownService.prototype.escape(text);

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
 * HTML's named character references that an attribute value decodes without a `;`, unless `=` or an ASCII letter or
 * digit follows (a spec pins jsdom and happy-dom to this list).
 */
export const LEGACY_REF_NAMES = (
  "AElig AMP Aacute Acirc Agrave Aring Atilde Auml COPY Ccedil ETH Eacute Ecirc Egrave Euml GT Iacute Icirc Igrave " +
  "Iuml LT Ntilde Oacute Ocirc Ograve Oslash Otilde Ouml QUOT REG THORN Uacute Ucirc Ugrave Uuml Yacute aacute acirc " +
  "acute aelig agrave amp aring atilde auml brvbar ccedil cedil cent copy curren deg divide eacute ecirc egrave eth " +
  "euml frac12 frac14 frac34 gt iacute icirc iexcl igrave iquest iuml laquo lt macr micro middot nbsp not ntilde " +
  "oacute ocirc ograve ordf ordm oslash otilde ouml para plusmn pound quot raquo reg sect shy sup1 sup2 sup3 szlig " +
  "thorn times uacute ucirc ugrave uml uuml yacute yen yuml"
).split(" ");
/**
 * What follows a `&` that an href attribute decodes: marked's character reference, a numeric one without its `;`, or a
 * legacy name. marked writes an href unescaped, so such a `&` is written `&amp;` there.
 */
const DECODED_IN_HREF = `${CHAR_REF_BODY}|#\\d|#[Xx][0-9a-fA-F]|(?:${LEGACY_REF_NAMES.join("|")})(?![=A-Za-z0-9])`;
const DECODED_AT = new RegExp(`&(?=${DECODED_IN_HREF})`, "y");
const decodedInHrefAt = (text: string, at: number): boolean => {
  DECODED_AT.lastIndex = at;
  return DECODED_AT.test(text);
};

/**
 * Writes text markup-free, left to right in one pass:
 *  - every `<` as `&lt;`;
 *  - a `>` as `&gt;` where Turndown's pair step (`/<(.+?)>/g`, with `[\s\S]` for `.`) would close a pair: the first
 *    `>` at least 2 characters after the first `<` not yet in a pair. Any other `>` stays: it opens nothing;
 *  - a `&` that starts a character reference as `\&`, or one an href decodes as `&amp;` inside `urls` (`[start, end)`
 *    pairs in order).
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
    } else if (ch === 38 /* & */) {
      while (u < urls.length && urls[u + 1] <= i) u += 2;
      if (u < urls.length && urls[u] <= i) written = decodedInHrefAt(text, i) ? "&amp;" : undefined;
      else written = startsCharRef(text, i) ? "\\&" : undefined;
    }
    if (written !== undefined) {
      out += text.slice(from, i) + written;
      from = i + 1;
    }
  }
  return from === 0 ? text : out + text.slice(from);
}

/**
 * Escapes every `_` of a run that has one escaped (CCC #1660): Turndown's escape skips the `_` right after one it
 * escaped, which marked then reads as emphasis. An untouched run (`a_b`) stays. Split on each doubled backslash, so
 * every backslash left in a piece escapes what follows it. Linear.
 *
 * @internal exported for the spec
 */
export function escapeUnderscoreRuns(text: string): string {
  if (!text.includes("\\_")) return text;
  return text
    .split("\\\\")
    .map((piece) => piece.replace(/[\\_]+/g, (run) => (run.includes("\\_") ? run.replace(/\\?_/g, "\\_") : run)))
    .join("\\\\");
}

/** What Turndown's `_` escape takes before a `_` it escapes: punctuation, a separator or a symbol. */
const UNDERSCORE_AFTER = /^[\p{P}\p{Z}\p{S}]$/u;
const SEPARATOR_CHAR = /^\p{Z}$/u;

let skippedScanned = 0;
/** @internal Test-only: the characters `escapeSkippedUnderscores`'s loops have read since load. */
export const skippedScannedChars = (): number => skippedScanned;

/**
 * Escapes every unescaped `_` that marked could read as an opener (CCC #1660): one after punctuation, a separator or a
 * symbol and not before a separator, as Turndown's escape means to. Its pattern consumes the characters around each `_`
 * it escapes, so it skips the next one in `_(_x`, and it leaves a `_` at the end of a text node, which the next node
 * may follow with punctuation (`a (_` then `<!---->`), a lone `_` included. A `_` followed only by whitespace counts as
 * at its node's end: a mark's edge whitespace is written outside its delimiter or tag (`<em>(a _</em> b_`). A `_` after
 * a letter or digit cannot open, so it stays. A `==` run before an added backslash is escaped too (`a\==\_`): the `==`
 * closer rule in highlight.marked.ts (`closingIndex`) closes before a non-word character. Both this and
 * `escapeHighlightOpeners` skip a `==` run after an odd number of backslashes, so neither doubles the other's escape.
 * Linear.
 *
 * @internal exported for the spec
 */
export function escapeSkippedUnderscores(text: string): string {
  if (!text.includes("_")) return text;
  let out = "";
  let from = 0;
  let slashes = 0;
  let tail = text.length;
  while (tail > 0 && /\s/.test(text[tail - 1])) tail--;
  skippedScanned += 2 * text.length - tail; // the trailing-whitespace trim and the forward pass
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "_" && slashes % 2 === 0 && (i + 1 >= tail || !SEPARATOR_CHAR.test(text[i + 1]))) {
      const low = text.charCodeAt(i - 1);
      const before = i >= 2 && low >= 0xdc00 && low <= 0xdfff ? text.slice(i - 2, i) : text[i - 1];
      if (i === 0 || UNDERSCORE_AFTER.test(before)) {
        let run = i;
        while (run > from && text[run - 1] === "=") run--;
        let slashesBefore = 0;
        while (run - slashesBefore > from && text[run - slashesBefore - 1] === "\\") slashesBefore++;
        skippedScanned += i - run + slashesBefore; // the backward `=` and `\` scans
        const equals = i - run >= 2 && slashesBefore % 2 === 0;
        out += equals ? `${text.slice(from, run)}\\${text.slice(run, i)}\\` : `${text.slice(from, i)}\\`;
        from = i;
      }
    }
    slashes = text[i] === "\\" ? slashes + 1 : 0;
  }
  return out + text.slice(from);
}

/** Each `:` after two others, as `\:`, so escaped text writes no `:::` callout fence (CCC #1713; a bare URL is not escaped). */
export const escapeColonRuns = (text: string): string => text.replace(/(?<=::):/g, "\\:");

/** Each step skips a character an earlier one escaped (see `escapeSkippedUnderscores`), so none doubles a backslash. */
const literal = (piece: string): string =>
  escapeColonRuns(escapeTildes(escapeHighlightOpeners(escapeUnderscoreRuns(escapeSkippedUnderscores(piece)))));

/**
 * A text node that starts like an ordered list marker with `)` (`1) a`) gets its `)` escaped, as Turndown's own escape
 * does for `1. a`: a node start can be a line start, where marked would read a list item.
 */
export const escapeParenListMarker = (escaped: string): string => escaped.replace(/^(\d+)\)(?=[ \t]|$)/, "$1\\)");

/**
 * Text after Turndown's escape: the literal escapes outside bare URLs, then `escapeMarkup` over the whole node (a pair
 * may span a URL). The literal escapes look only backwards (the `_` step also one character ahead, and escapes a `_`
 * at a piece's end), and a URL span ends at a space, `<` or the end, so escaping the pieces equals escaping the whole
 * outside the URLs, but for a `_` right before a URL, which is escaped.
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

/** In a title: `\`, `"`, a backtick, a line ending, a character reference's `&`, or a third `:` in a row. */
const TITLE_SPECIAL = new RegExp(`[\\\\"\`\\r\\n]|&(?=${CHAR_REF_BODY})|(?<=::):`, "g");
const TITLE_WRITTEN: Record<string, string> = { "&": "&amp;", "\n": "&#10;", "\r": "&#13;" };

/**
 * A link or image title for a `"…"` title: `\`, `"` and a backtick backslash-escaped (a raw backtick would pair with a
 * later code span, CCC #1582), a character reference's `&` as `&amp;`, and a line ending as a character reference (a
 * raw one ends a heading line, and a blank line ends the paragraph, leaving the rest of the title as raw Markdown), so
 * the title reads back as written. A third `:` in a row is backslash-escaped too (`escapeColonRuns`).
 */
export function escapeLinkTitle(title: string): string {
  return title.replace(TITLE_SPECIAL, (m) => TITLE_WRITTEN[m] ?? `\\${m}`);
}

/** In a destination: a backtick, `<`, a backslash, a `&` an href decodes, or a third `:` in a row. */
const DESTINATION_SPECIAL = new RegExp(`[\`<\\\\]|&(?=${DECODED_IN_HREF})|(?<=::):`, "g");
const DESTINATION_WRITTEN: Record<string, string> = { "`": "%60", "<": "%3C", "\\": "&#92;", "&": "&amp;", ":": "&#58;" };

/**
 * A link or image destination that reads back as the same href: a backtick as `%60` (marked writes it so on read-back
 * anyway, and a raw one would pair with a later code span), `<` as `%3C` (marked's `encodeURI` writes that too, and a
 * raw one could open an autolink or a tag), a backslash as `&#92;` (a raw one escapes the next character, and `\\` or
 * `%5C` reads back as `%5C`), a `&` the href would decode as `&amp;` (CCC #1620), and a third `:` in a row as `&#58;`
 * (CCC #1713; not `\:`, the label's escape: a label equal to its href would then be written bare, its `\` kept).
 */
export function safeDestination(href: string): string {
  return href.replace(DESTINATION_SPECIAL, (m) => DESTINATION_WRITTEN[m]);
}

/** What marked reads as a `<…>` autolink: a scheme, then no space, control character, `<` or `>`. */
const ANGLE_AUTOLINK = /^[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s\x00-\x1f<>]*$/;

const TEXT_NODE = 3;
/**
 * Whether what is written after `node` in its block would be taken into a bare URL `node` ends with: a leaf starting
 * with a non-space character, inline code or a formula. A parent mark's closing delimiter is not: marked reads the mark
 * before the URL inside it, and mark-edge-breaks.ts separates a closer the reader would refuse. Works before Turndown
 * runs (the url-ends.ts pre-pass) and during it.
 */
export function gluedAfter(node: TurndownDomNode): boolean {
  const leaf = adjacentLeaf(node, true, { isBlock: isBlockNode, stopAt: writesEdge });
  if (leaf === null || leaf.nodeName === "BR" || writesEdge(leaf)) return false;
  if (leaf.nodeType !== TEXT_NODE) return true; // a formula
  if (/^\S/.test(leaf.nodeValue ?? "")) return true;
  for (let at = leaf.parentNode; at && !isBlockNode(at); at = at.parentNode) if (at.nodeName === "CODE") return true;
  return false;
}

/** A bare `http(s)` URL: the only output Turndown writes bare for a link (a linkified URL), and so the only one wrapped. */
const HTTP_URL = /^https?:\/\//;

/**
 * A link Turndown brackets only for a parenthesis in its href (`filterLinkHref` writes `%28`/`%29`; the href has no
 * space, as `ANGLE_AUTOLINK` checked): no title, and its label is text that is its href, which `safeDestination` keeps.
 */
const autolinkOnly = (node: Element, href: string): boolean =>
  /[()]/.test(href) &&
  !node.getAttribute("title") &&
  node.textContent === href &&
  Array.from(node.childNodes).every((c) => c.nodeType === TEXT_NODE) &&
  safeDestination(href) === href;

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
 *  - An `http(s)` link whose text is its href, which `<…>` and `safeDestination` keep, is written `<url>` when what
 *    follows is glued to it (`gluedAfter`), so the next read does not take that into the URL, when it holds a `*`,
 *    which would otherwise close an enclosing italic or bold run (`*https://x.org/a*b*`), or when Turndown would bracket
 *    it for a parenthesis; other bare output is the text of a dropped href and never becomes `<…>`.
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
        const href = node.getAttribute("href")?.trim() ?? "";
        const angle =
          HTTP_URL.test(href) &&
          ANGLE_AUTOLINK.test(href) &&
          (out === href ? out.includes("*") || gluedAfter(node) : autolinkOnly(node, href));
        return angle ? `<${href}>` : out;
      });
    },
  };
  return { rule, inLabel: () => open.size > 0 };
}

/** The attribute `endGluedUrls` (url-ends.ts) marks a glued bare URL over its `MAX_URL` with. */
export const URL_END = "data-ccc-url-end";

/**
 * CCC #1587, #1620 — a glued bare URL too long for the url-ends.ts pre-pass to make a link: written as its escaped text
 * followed by an empty comment `<!---->`, which ends it, adds no text and leaves marked's own trim as it was. Only a
 * span whose one child is text holding one whole bare URL matches, so other input carrying the attribute is written as
 * before.
 */
export const urlEndRule = {
  filter: (node: Element): boolean => {
    if (node.nodeName !== "SPAN" || !node.hasAttribute(URL_END) || node.childNodes.length !== 1) return false;
    const text = node.firstChild!;
    if (text.nodeType !== TEXT_NODE) return false;
    URL_AT.lastIndex = 0;
    return URL_AT.exec(text.nodeValue ?? "")?.[0].length === (text.nodeValue ?? "").length;
  },
  replacement: (content: string): string => `${content}<!---->`,
};

/**
 * Installs the literal-text rules: wraps the service's text escape (`escapeLabel`'s steps inside a link label, and
 * outside bare URLs elsewhere), installs `linkRule` ahead of the stock link rule, `urlEndRule`, and the heading rule of
 * paragraph-markdown.ts (`headingRule`, CCC #1582). A rule added here goes ahead of every stock rule, and no plugin adds
 * a heading or link rule or a rule for a plain `<span>`.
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
