/**
 * CCC #1573, #1582 — a paragraph's Markdown: its edge breaks written as `<br>` (`blockEdgeBreaks`), and tag-like text
 * split by a hard break written so it reads back as text; a heading's Markdown gets the same tag escape. Fork-owned;
 * `paragraphMarkdown` is called from the paragraph rule in markdown/utils/turndown.utils.ts, `headingRule` is installed
 * by `installLiteralTextRules` (literal-escape.ts).
 *
 * The text escape (literal-escape.ts, CCC #1588) writes every text `<` as `&lt;`, so this pass is a backstop for a raw
 * `<` another rule writes: tag-like text a hard break splits (`<span` + break + `title="x">`), which marked would read
 * back as inline HTML, and a paragraph line start where `<div`, `<pre`, `<!--` and the like open an HTML block even with
 * no `>`. `escapeTagsAcrossBreaks` writes such a `<` as `&lt;`, which reads back as `<`. It leaves alone a `<` inside a
 * code span, and tag-like text that no hard break splits.
 *
 * CCC #1713 — a leading whitespace character (one Turndown keeps: a no-break space, an ideographic space) is written as a
 * character reference (`&#xA0;`, `leadingSpaceReference`): the reader trims it at the page start, a callout's start and
 * a heading's or a table cell's edges, and after a to-do's `[ ]` it stops the item reading back as a to-do.
 */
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

const hasCode = (content: string, node: HTMLElement): boolean =>
  content.includes("<") && content.includes("`") && node.getElementsByTagName("code").length > 0;

/** The paragraphs whose Markdown is empty, recorded as the paragraph rule writes them (CCC #1600). */
const WROTE_NOTHING = new WeakSet<Node>();

/** Whether the paragraph rule wrote `paragraph` as nothing (`task-item.ts`: an item's empty first paragraph). */
export const wroteNothing = (paragraph: Node): boolean => WROTE_NOTHING.has(paragraph);

/** The blocks whose rule writes a leading whitespace character as a reference: the paragraph and heading rules. */
export const WRITES_LEADING_REFERENCE: ReadonlySet<string> = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6"]);

/** `markdown` with a leading whitespace character as a character reference (only the first: the rest is not trimmed). */
export function leadingSpaceReference(markdown: string): string {
  if (!/^\s/.test(markdown)) return markdown;
  return `&#x${markdown.charCodeAt(0).toString(16).toUpperCase()};${markdown.slice(1)}`;
}

/** The paragraph rule's content: edge breaks as `<br>`, then `escapeTagsAcrossBreaks` and `leadingSpaceReference`. */
export function paragraphMarkdown(content: string, node: HTMLElement, br: string): string {
  const text = blockEdgeBreaks(content, br);
  const markdown = leadingSpaceReference(escapeTagsAcrossBreaks(text, hasCode(text, node)));
  if (markdown === "") WROTE_NOTHING.add(node);
  return markdown;
}

/** A heading's content (every break in it is `<br>`, mark-edge-breaks.ts), then `escapeTagsAcrossBreaks` and `leadingSpaceReference`. */
export function headingMarkdown(content: string, node: HTMLElement): string {
  return leadingSpaceReference(escapeTagsAcrossBreaks(content, hasCode(content, node), true));
}

export interface HeadingRule {
  filter: string[];
  replacement(content: string, node: Element, options: unknown): string;
}

/** The stock heading rule, its content through `headingMarkdown` first (CCC #1582, #1593). */
export function headingRule(stock: HeadingRule): HeadingRule {
  return {
    filter: stock.filter,
    replacement: (content, node, options) => stock.replacement(headingMarkdown(content, node as HTMLElement), node, options),
  };
}

let tagEscapeScanned = 0;
/**
 * @internal Test-only: the steps `escapeTagsAcrossBreaks` has taken since load: its main loop's positions, the
 * characters `codeSpans`, `unescapedAt` and `opensHtmlBlock` read, and `codeSpans`' backtick runs.
 */
export const tagEscapeScannedSteps = (): number => tagEscapeScanned;

/** A `<` that starts a paragraph line (after up to 3 spaces) and opens an HTML block of types 1–6. */
function opensHtmlBlock(text: string, at: number): boolean {
  let k = at;
  while (k > 0 && at - k < 3 && text[k - 1] === " ") k--;
  tagEscapeScanned += at - k;
  if (k > 0 && text[k - 1] !== "\n") return false;
  BLOCK_START.lastIndex = at;
  return BLOCK_START.test(text);
}

/** Whether the character at `at` has an even number of backslashes before it (so it is not backslash-escaped). */
function unescapedAt(text: string, at: number): boolean {
  let k = at;
  while (k > 0 && text[k - 1] === "\\") k--;
  tagEscapeScanned += at - k;
  return (at - k) % 2 === 0;
}

const NONE = -1;

/**
 * 1 at each position inside a code span, delimiters included, as CommonMark pairs backtick runs: an opener is a run
 * that is not backslash-escaped (an escaped run opens after its first backtick, one shorter), closed by the next run of
 * exactly its length; backslashes inside a span are literal, so a closer may follow one; a run with no closer is text.
 * This models the code elements as written. Linear: per run, the next run of each length is found right to left.
 */
function codeSpans(text: string): Uint8Array {
  const inside = new Uint8Array(text.length);
  const starts: number[] = [];
  const lengths: number[] = [];
  let i = text.indexOf("`");
  tagEscapeScanned += i === -1 ? text.length : i;
  while (i !== -1) {
    let j = i;
    while (text[j] === "`") j++;
    starts.push(i);
    lengths.push(j - i);
    i = text.indexOf("`", j);
    tagEscapeScanned += (i === -1 ? text.length : i) - starts[starts.length - 1] + 1; // the run, the gap, the run's pairing
  }
  const skip = starts.map((s) => (unescapedAt(text, s) ? 0 : 1));
  const closer = new Int32Array(starts.length).fill(NONE);
  const nextOfLength = new Map<number, number>();
  for (let r = starts.length - 1; r >= 0; r--) {
    const opens = lengths[r] - skip[r];
    if (opens > 0) closer[r] = nextOfLength.get(opens) ?? NONE;
    nextOfLength.set(lengths[r], r);
  }
  for (let r = 0; r < starts.length; r++) {
    const c = closer[r];
    if (c === NONE) continue;
    inside.fill(1, starts[r] + skip[r], starts[c] + lengths[c]);
    tagEscapeScanned += starts[c] + lengths[c] - starts[r] - skip[r];
    r = c;
  }
  return inside;
}

const LETTER = /^[a-zA-Z]$/;
const letterAt = (text: string, at: number): boolean => LETTER.test(text[at] ?? "");

/** A character of marked's tag name after its first letter: `[\w-]`, and `:` in a closing tag. */
function nameChar(code: number, closing: boolean): boolean {
  return (
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 ||
    code === 45 || (closing && code === 58)
  );
}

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
 * One character of a tag scan, over-approximating marked's tag. Inside a quoted value every character is value text.
 * Outside quotes, a `<` this pass rewrites is the source character `&` to marked (as is a text `<`, which reaches this
 * pass as `&lt;`), which its tag takes as unquoted value text after `=` and nowhere else, so it ends the tag between
 * attributes; any other `<` (markup a writer adds, or code; backslash-escaped or not) and a backtick end the tag. In
 * a paragraph a raw `<br>` or `<br/>` is not a `<` here but a break read as a space (`breakStep`): a table cell writes
 * it as one.
 */
function step(state: number, ch: string, rewritten: boolean): number {
  if (state === DOUBLE) return ch === '"' ? TAG : DOUBLE;
  if (state === SINGLE) return ch === "'" ? TAG : SINGLE;
  if (ch === ">") return CLOSES;
  if (ch === "`") return ENDS;
  if (ch === "<") return rewritten && state !== TAG ? VALUE : ENDS;
  if (ch === '"') return DOUBLE;
  if (ch === "'") return SINGLE;
  if (ch === "=") return EQ;
  if (SPACE.test(ch)) return state === VALUE ? TAG : state;
  return state === TAG ? TAG : VALUE;
}

/** A whole raw `<br>` or `<br/>` in a paragraph's tag scan: a space outside quotes, value text inside them. */
function breakStep(state: number): number {
  return state === VALUE ? TAG : state;
}

/** Tag scan outcomes are kept for the next `HISTORY` positions, enough to step over a `<br/>`. */
const HISTORY = 6;

/**
 * Writes as `&lt;` each `<` in a paragraph's (or, with `heading`, a heading's) Markdown that would read back as raw HTML
 * across a hard break:
 *  1. in a paragraph, at a line start (after up to 3 spaces), one that opens an HTML block of types 1–6, break or not;
 *  2. elsewhere, an unescaped one that opens marked's inline tag (a name `[a-zA-Z][\w-]*`, or `[a-zA-Z][\w:-]*` in a
 *     closing tag, then a space, `/` or `>`), comment, processing instruction, declaration or CDATA section,
 *     over-approximated toward escaping, whose closer exists with a hard break (`\n`, `<br>`, `<br/>`) before it. A tag
 *     closes at the first `>` outside a `"…"` or `'…'` value (`step`).
 * A paragraph reads a raw `<br>` or `<br/>` in a tag as a space (a table cell writes it as one); a heading keeps it, so
 * there it is a `<` that ends a tag outside quotes. Left alone, when the content has inline code: a `<` inside a code
 * span (`codeSpans`), on the premise that the code elements read back as written (no writer puts a raw backtick
 * outside code) and a `<` this pass rewrites opens nothing. A `<` before a code span is scanned as usual. A `<` right
 * after a bare URL is rewritten too: the `&lt;` joins the URL, but left raw it opens the tag. Linear: one right-to-left
 * pass keeps the next closer, break and name end, and the outcome of a tag scan from the next position in each state,
 * so a tag sees which `<` after it this pass rewrites.
 */
export function escapeTagsAcrossBreaks(content: string, hasInlineCode: boolean, heading = false): string {
  if (!content.includes("<")) return content;
  const n = content.length;
  const inCode = hasInlineCode ? codeSpans(content) : null;
  const brLengthAt = (q: number): number =>
    content.startsWith("<br>", q) ? 4 : content.startsWith("<br/>", q) ? 5 : 0;
  // Whether a tag name ending at q is followed by what marked's tag takes next.
  const endsName = (q: number, closing: boolean): boolean => {
    const ch = content[q] ?? "";
    return SPACE.test(ch) || ch === ">" || (!closing && ch === "/") || (!heading && brLengthAt(q) > 0);
  };
  const rewritten: number[] = [];
  // The first of each at or after p + 1 (n: none); `?>` keeps two, as `<?>` does not close at its own `?`.
  let nextBreak = n;
  let nextGt = n;
  let nextCommentEnd = n;
  let nextCdataEnd = n;
  let nextPiEnd = n;
  let nextPiEnd2 = n;
  // The end of a tag name: the first non-name character at or after p + 1, and (closing) at or after p + 2.
  let nameEnd = n;
  let closingNameEnd = n;
  let closingNameEnd2 = n;
  // A tag scan from position q in each state, at slot (q % HISTORY) * STATES + state: the index of its closing `>`
  // (NONE: it never closes, as from any q >= n) and whether a break starts before that `>`.
  const close = new Int32Array(HISTORY * STATES).fill(NONE);
  const broken = new Uint8Array(HISTORY * STATES);
  const at = (q: number, state: number): number => (q % HISTORY) * STATES + state;
  for (let p = n - 1; p >= 0; p--) {
    tagEscapeScanned++;
    const ch = content[p];
    const brLength = brLengthAt(p);
    const isBreak = ch === "\n" || brLength > 0;
    let rewrite = false;
    if (ch === "<" && inCode?.[p] !== 1) {
      if (!heading && opensHtmlBlock(content, p)) rewrite = true;
      else if (unescapedAt(content, p)) {
        const next = content[p + 1] ?? "";
        let closer = NONE;
        if (content.startsWith("<!--", p)) {
          const shortComment = content[p + 4] === ">" || content.startsWith("->", p + 4); // `<!-->`, `<!--->`
          if (!shortComment) closer = nextCommentEnd;
        } else if (content.startsWith("<![CDATA[", p)) closer = nextCdataEnd;
        else if (next === "!" && letterAt(content, p + 2)) closer = nextGt;
        else if (next === "?") closer = nextPiEnd === p + 1 ? nextPiEnd2 : nextPiEnd;
        else if (
          (letterAt(content, p + 1) && endsName(nameEnd, false)) ||
          (next === "/" && letterAt(content, p + 2) && endsName(closingNameEnd2, true))
        ) {
          rewrite = close[at(p + 1, TAG)] !== NONE && broken[at(p + 1, TAG)] === 1;
        }
        if (closer !== NONE && closer < n) rewrite = nextBreak < closer;
      }
      if (rewrite) rewritten.push(p);
    }

    const whole = heading ? 0 : brLength;
    for (let state = 0; state < STATES; state++) {
      const to = whole > 0 ? breakStep(state) : step(state, ch, rewrite);
      const from = p + (whole || 1);
      close[at(p, state)] = to === CLOSES ? p : to === ENDS ? NONE : close[at(from, to)];
      broken[at(p, state)] = to >= 0 && (isBreak || broken[at(from, to)] === 1) ? 1 : 0;
    }

    if (isBreak) nextBreak = p;
    const code = content.charCodeAt(p);
    if (!nameChar(code, false)) nameEnd = p;
    closingNameEnd2 = closingNameEnd;
    if (!nameChar(code, true)) closingNameEnd = p;
    if (ch === ">") nextGt = p;
    else if (ch === "-" && content.startsWith("-->", p)) nextCommentEnd = p;
    else if (ch === "]" && content.startsWith("]]>", p)) nextCdataEnd = p;
    else if (ch === "?" && content[p + 1] === ">") [nextPiEnd, nextPiEnd2] = [p, nextPiEnd];
  }
  if (rewritten.length === 0) return content;
  let out = "";
  let from = 0;
  for (let i = rewritten.length - 1; i >= 0; i--) {
    out += content.slice(from, rewritten[i]) + "&lt;";
    from = rewritten[i] + 1;
  }
  return out + content.slice(from);
}
