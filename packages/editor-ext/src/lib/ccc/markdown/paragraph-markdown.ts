/**
 * CCC #1573, #1582 — a paragraph's Markdown: its edge breaks written as `<br>` (`blockEdgeBreaks`), and no tag-like
 * text in it reads back as raw HTML. Fork-owned; called from the paragraph rule in markdown/utils/turndown.utils.ts.
 *
 * Turndown escapes a `<…>` pair only inside one text node, so text split by a hard break (`<span` + break +
 * `title="x">`) is written as a tag marked reads back as inline HTML; and at a line start `<div`, `<pre`, `<!--` and
 * the like open an HTML block even with no `>`, taking in the text after it. `escapeTagsAcrossBreaks` writes such a `<`
 * as `&lt;`, which reads back as `<`. Headings never come here.
 */
import { URL_AT, URL_START } from "./literal-escape";
import { blockEdgeBreaks } from "./mark-edge-breaks";

/**
 * The tag names of a CommonMark type 6 HTML block, as marked 17 lists them (`Lexer.rules.block.gfm.html`, `h[1-6]`
 * spelled out). A hand copy: the editor-compat markdown-break-edges-tags spec pins it against marked.
 */
export const BLOCK_TAG_NAMES: readonly string[] = [
  "address", "article", "aside", "base", "basefont", "blockquote", "body", "caption", "center", "col", "colgroup",
  "dd", "details", "dialog", "dir", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "frame",
  "frameset", "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hr", "html", "iframe", "legend", "li", "link",
  "main", "menu", "menuitem", "meta", "nav", "noframes", "ol", "optgroup", "option", "p", "param", "search", "section",
  "summary", "table", "tbody", "td", "tfoot", "th", "thead", "title", "tr", "track", "ul",
];

/** The start of an HTML block of types 1–6 at a `<` (never type 7, which the converter's own inline HTML opens). */
const BLOCK_START = new RegExp(
  "<(?:(?:script|pre|style|textarea)(?=[\\s>]|$)|!--|\\?|![a-z]|!\\[CDATA\\[|" +
    `\\/?(?:${BLOCK_TAG_NAMES.join("|")})(?=[\\s>]|\\/>|$))`,
  "iy",
);

/** The paragraph rule's content: edge breaks as `<br>`, then `escapeTagsAcrossBreaks`. */
export function paragraphMarkdown(content: string, node: HTMLElement, br: string): string {
  const text = blockEdgeBreaks(content, br);
  return escapeTagsAcrossBreaks(text, text.includes("<") && node.getElementsByTagName("code").length > 0);
}

/** A `<` that starts a paragraph line (after up to 3 spaces) and opens an HTML block of types 1–6. */
function opensHtmlBlock(text: string, at: number): boolean {
  let k = at;
  while (k > 0 && at - k < 3 && text[k - 1] === " ") k--;
  if (k > 0 && text[k - 1] !== "\n") return false;
  BLOCK_START.lastIndex = at;
  return BLOCK_START.test(text);
}

/** Whether the character at `at` has an even number of backslashes before it (so it is not escaped). */
function unescapedAt(text: string, at: number): boolean {
  let k = at;
  while (k > 0 && text[k - 1] === "\\") k--;
  return (at - k) % 2 === 0;
}

/** The positions of a `<` where a bare URL (marked's `url` match, `URL_AT`) ends; an `&lt;` there would join the URL. */
function bareUrlEnds(text: string): Set<number> {
  const ends = new Set<number>();
  URL_START.lastIndex = 0;
  for (let start = URL_START.exec(text); start !== null; start = URL_START.exec(text)) {
    URL_AT.lastIndex = start.index;
    const url = URL_AT.exec(text);
    if (url === null) continue;
    const end = start.index + url[0].length;
    if (text[end] === "<") ends.add(end);
    URL_START.lastIndex = end;
  }
  return ends;
}

const NONE = -1;

const LETTER = /^[a-zA-Z]$/;
const letterAt = (text: string, at: number): boolean => LETTER.test(text[at] ?? "");

/** Tag scan states: between attributes, after `=`, in an unquoted value, in a `"…"` or a `'…'` value; and its ends. */
const TAG = 0;
const EQ = 1;
const VALUE = 2;
const DOUBLE = 3;
const SINGLE = 4;
const STATES = 5;
const CLOSES = -2;
const ENDS = -1;
const SPACE = /\s/;

/**
 * One character of a tag scan, over-approximating marked's tag. A `<` this pass escapes reads back as `&`, which marked
 * takes only as unquoted value text; a raw `<`, an unquoted backtick, or an escaped `<` anywhere else ends the tag.
 * A raw `<br>` or `<br/>` is not a `<` here but a break read as a space (`breakStep`): a table cell writes it as one.
 */
function step(state: number, ch: string, escaped: boolean): number {
  if (state === DOUBLE) return ch === '"' ? TAG : DOUBLE;
  if (state === SINGLE) return ch === "'" ? TAG : SINGLE;
  if (ch === ">") return CLOSES;
  if (ch === "`") return ENDS;
  if (ch === "<") return escaped && state !== TAG ? VALUE : ENDS;
  if (ch === '"') return DOUBLE;
  if (ch === "'") return SINGLE;
  if (ch === "=") return EQ;
  if (SPACE.test(ch)) return state === VALUE ? TAG : state;
  return state === TAG ? TAG : VALUE;
}

/** A whole raw `<br>` or `<br/>` in a tag scan: a space outside quotes, value text inside them. */
function breakStep(state: number): number {
  return state === VALUE ? TAG : state;
}

/** Tag scan outcomes are kept for the next `HISTORY` positions, enough to step over a `<br/>`. */
const HISTORY = 6;

/**
 * Writes as `&lt;` each `<` in a paragraph's Markdown that would read back as raw HTML across a hard break:
 *  1. at a line start (after up to 3 spaces), one that opens an HTML block of types 1–6, break or not;
 *  2. elsewhere, an unescaped one that opens marked's inline tag, comment, processing instruction, declaration or
 *     CDATA section, over-approximated toward escaping, whose closer exists with a hard break (`\n`, `<br>`, `<br/>`)
 *     before it. A tag closes at the first `>` outside a `"…"` or `'…'` value (`step`).
 * Left alone: a `<` where a bare URL ends and, when the paragraph has inline code, a `<` with a backtick after it on its
 * line (it may be code text). Linear: one right-to-left pass keeps the next closer, break and backtick, and the outcome
 * of a tag scan from the next position in each state, so a tag sees which `<` after it this pass escapes.
 */
export function escapeTagsAcrossBreaks(content: string, hasInlineCode: boolean): string {
  if (!content.includes("<")) return content;
  const n = content.length;
  const urlEnds = bareUrlEnds(content);
  const escaped: number[] = [];
  // The first of each at or after p + 1 (n: none); `?>` keeps two, as `<?>` does not close at its own `?`.
  let nextBreak = n;
  let nextNewline = n;
  let nextBacktick = n;
  let nextGt = n;
  let nextCommentEnd = n;
  let nextCdataEnd = n;
  let nextPiEnd = n;
  let nextPiEnd2 = n;
  // A tag scan from position q in each state, at slot (q % HISTORY) * STATES + state: the index of its closing `>`
  // (NONE: it never closes, as from any q >= n) and whether a break starts before that `>`.
  const close = new Int32Array(HISTORY * STATES).fill(NONE);
  const broken = new Uint8Array(HISTORY * STATES);
  const at = (q: number, state: number): number => (q % HISTORY) * STATES + state;
  for (let p = n - 1; p >= 0; p--) {
    const ch = content[p];
    const brLength = content.startsWith("<br>", p) ? 4 : content.startsWith("<br/>", p) ? 5 : 0;
    const isBreak = ch === "\n" || brLength > 0;
    let escape = false;
    if (ch === "<") {
      if (opensHtmlBlock(content, p)) escape = true;
      else if (unescapedAt(content, p) && !urlEnds.has(p) && !(hasInlineCode && nextBacktick < nextNewline)) {
        const next = content[p + 1] ?? "";
        let closer = NONE;
        if (content.startsWith("<!--", p)) {
          const shortComment = content[p + 4] === ">" || content.startsWith("->", p + 4); // `<!-->`, `<!--->`
          if (!shortComment) closer = nextCommentEnd;
        } else if (content.startsWith("<![CDATA[", p)) closer = nextCdataEnd;
        else if (next === "!" && letterAt(content, p + 2)) closer = nextGt;
        else if (next === "?") closer = nextPiEnd === p + 1 ? nextPiEnd2 : nextPiEnd;
        else if (letterAt(content, p + 1) || (next === "/" && letterAt(content, p + 2))) {
          escape = close[at(p + 1, TAG)] !== NONE && broken[at(p + 1, TAG)] === 1;
        }
        if (closer !== NONE && closer < n) escape = nextBreak < closer;
      }
      if (escape) escaped.push(p);
    }

    for (let state = 0; state < STATES; state++) {
      const to = brLength > 0 ? breakStep(state) : step(state, ch, escape);
      const from = p + (brLength || 1);
      close[at(p, state)] = to === CLOSES ? p : to === ENDS ? NONE : close[at(from, to)];
      broken[at(p, state)] = to >= 0 && (isBreak || broken[at(from, to)] === 1) ? 1 : 0;
    }

    if (isBreak) nextBreak = p;
    if (ch === "\n") nextNewline = p;
    else if (ch === "`") nextBacktick = p;
    else if (ch === ">") nextGt = p;
    else if (ch === "-" && content.startsWith("-->", p)) nextCommentEnd = p;
    else if (ch === "]" && content.startsWith("]]>", p)) nextCdataEnd = p;
    else if (ch === "?" && content[p + 1] === ">") [nextPiEnd, nextPiEnd2] = [p, nextPiEnd];
  }
  if (escaped.length === 0) return content;
  let out = "";
  let from = 0;
  for (let i = escaped.length - 1; i >= 0; i--) {
    out += content.slice(from, escaped[i]) + "&lt;";
    from = escaped[i] + 1;
  }
  return out + content.slice(from);
}
