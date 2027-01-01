/**
 * CCC #1502, #1573, #1581 — a hard break at the edge of an italic, bold, strike or highlight run, of a link label
 * (`outsideEdgeBreaks`, used by `linkRule` in literal-escape.ts) or of a paragraph, and every hard break in a heading,
 * is written as inline `<br>`. Fork-owned; installed in markdown/utils/turndown.utils.ts. Tag-like text a break splits
 * is escaped afterwards, per paragraph and heading (paragraph-markdown.ts, CCC #1582).
 *
 * Turndown writes a `<br>` as two spaces and a newline and wraps a mark's content as it is, so a run that starts with a
 * break leaves its opening delimiter alone at the end of a line (`*  \nb*`), and one that ends with a break puts its
 * closing delimiter at the start of the next line. CommonMark reads a line `*` as an empty bullet item, a line `***`
 * (bold italic) as a thematic break and a line `==` as a heading underline, and a strike's `~~` cannot close across the
 * line, so a Markdown read-back changes the block structure or the marks. These rules write the run's leading and
 * trailing breaks outside its delimiters as inline `<br>`, which adds no newline: no delimiter starts or ends a line,
 * and no break meets a sibling's break as a blank line. In a GFM table row `collapseTableCellBreaks` turns that `<br>`
 * into a space, as it does every cell break. The break itself reads back without the mark (a break shows no mark). A
 * run that holds only breaks is written as those `<br>`, so the text on either side stays apart.
 *
 * A paragraph's leading and trailing breaks are written the same way (`blockEdgeBreaks`): as two spaces and a newline
 * the read-back trims them away. A line `<br>b` or `a<br>` is inline HTML, not an HTML block, since text shares the
 * line with the tag. A paragraph that holds only breaks is dropped, as an empty one is. An ATX heading is one line, so
 * a break anywhere in it would end the heading: every break in a heading (outside code) is written as `<br>`, and a
 * heading that holds only breaks keeps them.
 *
 * CCC #1592 — a sup/sub run's edge breaks go outside its tag the same way: a line holding only `<sup>` opens an HTML
 * block, which reads the break back as whitespace.
 *
 * CCC #1603 — a delimiter the reader would refuse (CommonMark flanking: `q**(a)**`; the `==` reader: `q==a==`) gets an
 * empty `<!---->` outside it, as a formula's `$` does (math-inline-source.ts): a token the import drops. The outer
 * character comes from the leaf walker, which stops at a parent mark or sup/sub; a flanking space, a break or a block
 * edge needs none. A leaf's raw character stands in for its written one, which at most adds a harmless boundary.
 *
 * CCC #1624 — an em or strong inside a `*` run of the other length stays `*`/`**` only where marked reads it back: each
 * edge joins the parent's run or a known written neighbour makes it one-sided, and no other run of its length opens the
 * parent. Otherwise it is written as `<em>`/`<strong>` tags (`nestedAsTags`); no `_` can open emphasis across them, as
 * the text escape escapes every one that could (literal-escape.ts). A highlight's trailing `=` each get a `<!---->`
 * (`endEquals`), and a following strike counts as its `~` (`neighbour`).
 *
 * CCC #1700 — a `*` run with no `*` parent whose closer touches a sibling `*` run's opener (`**a *b****c*`, which marked
 * reads as other runs) gets one `<!---->` after its closer (`neighbour`); touching runs inside a `*` run are written
 * as tags (CCC #1624).
 *
 * CCC #1701 — a highlight whose written text holds a `==` the reader could close at (in text, a link label or a URL,
 * where neither an escape nor a `<!---->` works) is written as `<mark>…</mark>` tags (`highlightStopsEarly`).
 *
 * The mark rules are Turndown's `emphasis`, `strong` and `highlight` (@joplin/turndown 4.0.82) and the GFM plugin's
 * `strikethrough` with those changes, the sup/sub rules its `superscript` and `subscript`, and the break rule its
 * `lineBreak` with the heading case added; installed after the plugins so the strike rule wins. Linear.
 */
import { type TurndownDomNode, adjacentLeaf, isMathInline } from "./turndown-node";

type MarkNode = TurndownDomNode;

interface MarkOptions {
  br: string;
  emDelimiter: string;
  strongDelimiter: string;
}

interface MarkRuleTurndown {
  addRule(
    key: string,
    rule: {
      filter: string[];
      replacement(content: string, node: MarkNode, options: MarkOptions, previousNode?: MarkNode | null): string;
    },
  ): unknown;
}

/**
 * The breaks at either edge of `content` and the text between them. A break in Turndown's output is `br + "\n"`, or
 * `<br/>` for a break right after another one; a nested mark's or sup/sub's moved break is `<br>`. No text matches:
 * the text escape writes every text `<` as `&lt;` (literal-escape.ts), and code content never reaches these rules.
 */
function edgeBreaks(content: string, br: string): { lead: number; inner: string; trail: number } {
  const breaks = [`${br}\n`, "<br/>", "<br>"];
  let start = 0;
  let end = content.length;
  let lead = 0;
  let trail = 0;
  for (let b = breaks.find((x) => content.startsWith(x, start)); b; b = breaks.find((x) => content.startsWith(x, start))) {
    start += b.length;
    lead++;
  }
  const endsWith = (x: string) => end - x.length >= start && content.endsWith(x, end);
  for (let b = breaks.find(endsWith); b; b = breaks.find(endsWith)) {
    end -= b.length;
    trail++;
  }
  return { lead, inner: content.slice(start, end), trail };
}

/**
 * `write(inner)` with the breaks at either edge of `content` written outside it as `<br>`; only breaks: the breaks.
 * Content with no edge break is passed to `write` as it is, blank or not (an empty link label stays `[](…)`). `write`
 * also learns whether a break was moved out before and after `inner`.
 */
export function outsideEdgeBreaks(
  content: string,
  br: string,
  write: (inner: string, breakBefore: boolean, breakAfter: boolean) => string,
): string {
  const { lead, inner, trail } = edgeBreaks(content, br);
  if (lead + trail === 0) return write(content, false, false);
  if (!inner.trim()) return "<br>".repeat(lead + trail);
  return "<br>".repeat(lead) + write(inner, lead > 0, trail > 0) + "<br>".repeat(trail);
}

const SEPARATOR = "<!---->";
/** @internal marked's (GFM) `punctuation`: what `*`, `**` and `~~` open after before punctuation; a spec pins it. */
export const OPENS_AFTER = /^(?![*_])[\s\p{P}\p{S}]/u;
/** @internal The punctuation marked's GFM `*` and `~~` delimiter rules test beside a delimiter; a spec pins it. */
export const DELIMITER_PUNCT = /^(?!~)[\p{P}\p{S}]/u;
/** @internal What marked's GFM `*` rules take after a run as no punctuation or space (past any `~`); a spec pins it. */
export const STAR_WORD = /^~*[^\s\p{P}\p{S}]/u;
/** @internal The same before a run, where `~` counts as a letter; a spec pins it. */
export const STAR_WORD_BEFORE = /^(?:[^\s\p{P}\p{S}]|~)/u;
/** @internal The same for the `~~` closer rule (`~` excluded); a spec pins it. */
export const STRIKE_WORD = /^[^\s\p{P}\p{S}]/u;
/** @internal What the `==` reader (highlight.marked.ts) will not open after or close before; a spec pins it. */
export const HIGHLIGHT_WORD = /^[\p{L}\p{N}_=]/u;

/**
 * @internal What the rules below pass as the character beside a delimiter when it is not a text character, each read by
 * the classes above as the written text would be. A spec pins what each does at an opener, a closer and a nested run.
 */
export const NEIGHBOUR = {
  /** Whitespace: a sibling mark's edge space, written outside it. */
  space: " ",
  /** A break, `<!---->` or tag written after: punctuation. */
  tagAfter: "<",
  /** A break, `<!---->` or tag written before: punctuation. */
  tagBefore: ">",
  /** A backslash-escaped character (a written `\~` included): the reader takes it as punctuation. */
  escaped: "\\",
  /** A formula's `$`: punctuation. */
  formula: "$",
  /**
   * A following sibling strike's `~~`: the `*` closer reads past it to the struck text, taken as a letter here, and `~`
   * before `~~` makes a run of 3.
   */
  strike: "~",
  /** A following top-level sibling run's `*` opener, which would join a `*` closer's run (CCC #1700). */
  star: "*",
  /** The parent run's own delimiter, which a nested run's delimiter joins (`oneSided` only). */
  joined: "joined",
} as const;

/**
 * @internal Whether the reader refuses `delimiter` as an opener after `before` with `first` the first character inside
 * it, and a boundary between `before` and the delimiter makes it open. `before` is "" at a token edge. marked reads
 * its last character (a whole emoji); the `==` reader its last UTF-16 unit (an emoji's low surrogate is no letter). A
 * `~` before `~~` makes a run of 3.
 */
export function boundaryBefore(delimiter: string, before: string, first: string): boolean {
  if (!before) return false;
  if (delimiter === "==") return HIGHLIGHT_WORD.test(before.slice(-1));
  const unit = codePointBefore(before, before.length);
  if (delimiter === "~~" && unit === "~") return true;
  return !OPENS_AFTER.test(unit) && DELIMITER_PUNCT.test(first);
}

/** @internal The closer's mirror of `boundaryBefore`: `last` is the last character inside, `after` the one after. */
export function boundaryAfter(delimiter: string, last: string, after: string): boolean {
  if (!after) return false;
  if (after === NEIGHBOUR.star) return delimiter[0] === "*";
  if (delimiter === "==") return HIGHLIGHT_WORD.test(after);
  if (delimiter === "~~" && after.startsWith("~")) return true;
  if (after === NEIGHBOUR.strike) return DELIMITER_PUNCT.test(last);
  return DELIMITER_PUNCT.test(last) && (delimiter === "~~" ? STRIKE_WORD : STAR_WORD).test(after);
}

const TEXT_NODE = 3;
const WRITES_EDGE = new Set(["EM", "I", "STRONG", "B", "DEL", "S", "STRIKE", "MARK", "SUP", "SUB"]);
/** Whether `node` writes a delimiter at its own edges (a mark, sup or sub). */
export const writesEdge = (node: TurndownDomNode): boolean => WRITES_EDGE.has(node.nodeName);

/** Inline levels the walks below climb or descend: past it a nested run is written as tags, a neighbour stays raw. */
const NESTED_DEPTH = 8;
const STRIKES = new Set(["DEL", "S", "STRIKE"]);

/**
 * The outermost mark around `leaf` that is no ancestor of `node`: the sibling run whose delimiter is written between
 * them (`linked`: a link around that mark or around `node`, below their common ancestor, whose `[` or `](…)` is
 * written between them instead). Climbs at most NESTED_DEPTH levels from either; no mark when there is none or the
 * climb gives up.
 */
function siblingMark(node: TurndownDomNode, leaf: TurndownDomNode): { mark: TurndownDomNode | null; linked: boolean } {
  // Each ancestor of `node`, and whether a link sits between `node` and it.
  const ancestors = new Map<TurndownDomNode, boolean>();
  let nodeLinked = false;
  for (let at = node.parentNode, level = 0; at && level <= NESTED_DEPTH; at = at.parentNode, level++) {
    ancestors.set(at, nodeLinked);
    if (at.nodeName === "A") nodeLinked = true;
  }
  let mark: TurndownDomNode | null = null;
  let linked = false;
  for (let at = leaf.parentNode, level = 0; at && level <= NESTED_DEPTH; at = at.parentNode, level++) {
    const below = ancestors.get(at);
    if (below !== undefined) return { mark, linked: linked || below };
    if (writesEdge(at)) [mark, linked] = [at, false];
    else if (at.nodeName === "A") linked = true;
  }
  return { mark: null, linked: false };
}

/**
 * The raw character next to `node` in its block (`$` for a formula): "" at a block edge, a break or a parent's edge.
 * A following sibling strike gives `~`, which it writes first: the `*` closer reads past it to the struck text, taken
 * as a letter, though it may start with punctuation (CCC #1624). A top-level `*` run touching a sibling `*` run gives `*` forward, so the
 * closer gets the one `<!---->`, and `>` backward, that `<!---->` (CCC #1700); a text `*` is written escaped.
 * Elsewhere the raw character at most adds a harmless boundary.
 */
function neighbour(node: MarkNode, forward: boolean): string {
  const leaf = adjacentLeaf(node, forward, { stopAt: writesEdge });
  if (!leaf) return "";
  const text = leaf.nodeType === TEXT_NODE ? leaf.nodeValue ?? "" : "";
  const raw = isMathInline(leaf) ? NEIGHBOUR.formula : forward ? codePointAt(text, 0) : codePointBefore(text, text.length);
  if (!raw || /^\s/.test(raw) || (!forward && !STAR_MARKS.has(node.nodeName))) return raw;
  const { mark, linked } = siblingMark(node, leaf);
  const touches = mark && !linked && STAR_MARKS.has(mark.nodeName) && STAR_MARKS.has(node.nodeName);
  if (touches && starAncestors(node)?.length === 0) return forward ? NEIGHBOUR.star : NEIGHBOUR.tagBefore;
  if (!forward) return raw;
  if (STRIKES.has(mark?.nodeName ?? "")) return NEIGHBOUR.strike;
  return raw === "*" ? NEIGHBOUR.escaped : raw;
}

const codePointAt = (s: string, i: number): string => {
  const cp = s.codePointAt(i);
  return cp === undefined ? "" : String.fromCodePoint(cp);
};
const codePointBefore = (s: string, end: number): string => {
  if (end <= 0) return "";
  const low = s.charCodeAt(end - 1);
  return end >= 2 && low >= 0xdc00 && low <= 0xdfff ? s.slice(end - 2, end) : s.slice(end - 1, end);
};

/**
 * The character inside a delimiter run at `inner`'s start or end: a nested `*` delimiter joins the run of a `*` one, so
 * it is passed over. A backslash-escaped last character gives `\`: the reader takes any escaped character as
 * punctuation, a written `\~` included (CCC #1624).
 */
function innerEdge(inner: string, delimiter: string, atStart: boolean): string {
  const join = delimiter[0] === "*" ? "*" : "";
  let start = 0;
  let end = inner.length;
  if (join) {
    while (start < end && inner[start] === join) start++;
    while (end > start && inner[end - 1] === join) end--;
  }
  if (start >= end) return "";
  if (atStart) return codePointAt(inner, start);
  let slash = end - 2;
  while (slash >= start && inner[slash] === "\\") slash--;
  return (end - 2 - slash) % 2 === 1 ? NEIGHBOUR.escaped : codePointBefore(inner, end);
}

const STAR_MARKS = new Set(["EM", "I", "STRONG", "B"]);
const starLength = (node: TurndownDomNode): number => (node.nodeName === "EM" || node.nodeName === "I" ? 1 : 2);

/**
 * The `*` runs around `node` up to its block or link, innermost first; null past NESTED_DEPTH levels (too deep to
 * tell). One climb for both `nestedAsTags` and `neighbour`'s #1700 seam, so a touching run gets exactly one of them.
 */
function starAncestors(node: TurndownDomNode): TurndownDomNode[] | null {
  const runs: TurndownDomNode[] = [];
  let at = node.parentNode;
  for (let level = 0; at && at.isBlock === false && at.nodeName !== "A"; at = at.parentNode, level++) {
    if (level >= NESTED_DEPTH) return null;
    if (STAR_MARKS.has(at.nodeName)) runs.push(at);
  }
  return runs;
}
const JOINED = NEIGHBOUR.joined;
const isPlainSpan = (node: TurndownDomNode): boolean => node.nodeName === "SPAN" && !isMathInline(node);

/**
 * Whether Turndown writes whitespace between `at` and its sibling mark `sibling`: the mark's edge whitespace, which
 * Turndown writes outside it (its `flankingWhitespace`). A preceding sibling has it set; a following one is not entered
 * yet, so its leading whitespace is computed as Turndown will, which drops an ASCII run when `at` ends with a space.
 */
function flankedBySpace(at: TurndownDomNode, sibling: MarkNode, forward: boolean): boolean {
  if (!forward) return !!sibling.flankingWhitespace?.trailing;
  const lead = /^\s*/.exec(sibling.textContent ?? "")![0];
  const ascii = /^[ \t\r\n]*/.exec(lead)![0];
  const before = at.nodeType === TEXT_NODE ? at.nodeValue : at.textContent;
  return (ascii && / $/.test(before ?? "") ? lead.slice(ascii.length) : lead) !== "";
}

/**
 * The character written next to `node` inside `ancestor` (`JOINED`: the ancestor's own delimiter), through plain spans
 * only; null when unknown (a link, code, media, too deep, or a sibling mark with no whitespace written at that edge). A
 * text leaf's raw character stands in for its written one, but a following `~` is written `\~`; a break and a formula
 * count as punctuation. Not `adjacentLeaf`: this walk stops at a sibling mark and at `ancestor`.
 */
function writtenNeighbour(node: TurndownDomNode, forward: boolean, ancestor: TurndownDomNode): string | null {
  let at = node;
  for (let level = 0; level <= NESTED_DEPTH; ) {
    let next = forward ? at.nextSibling : at.previousSibling;
    if (!next) {
      at = at.parentNode!;
      if (at === ancestor) return JOINED;
      if (!isPlainSpan(at)) return null;
      level++;
      continue;
    }
    if (writesEdge(next)) return flankedBySpace(at, next, forward) ? NEIGHBOUR.space : null;
    for (; next && isPlainSpan(next) && level <= NESTED_DEPTH; level++) {
      at = next;
      next = forward ? next.firstChild : next.lastChild;
    }
    if (!next) continue;
    at = next;
    if (at.nodeType === TEXT_NODE) {
      const text = at.nodeValue ?? "";
      if (!text) continue;
      const unit = forward ? codePointAt(text, 0) : text.slice(-1);
      return forward && unit === "~" ? NEIGHBOUR.escaped : unit;
    }
    if (at.nodeName === "BR") return forward ? NEIGHBOUR.tagAfter : NEIGHBOUR.tagBefore;
    return isMathInline(at) && /\S/.test(at.textContent ?? "") ? NEIGHBOUR.formula : null;
  }
  return null;
}

/**
 * @internal Whether a `*` run with `outside` beside it and `inside` within can only open (or only close, `closing`:
 * `inside` is then before the run) here.
 */
export const oneSided = (outside: string | null, inside: string, closing = false): boolean =>
  outside === JOINED ||
  (outside !== null &&
    (/^\s/.test(outside)
      ? /^\S/.test(inside)
      : DELIMITER_PUNCT.test(outside) && (closing ? STAR_WORD_BEFORE : STAR_WORD).test(inside)));

/**
 * CCC #1624 — whether an em or strong inside a `*` run of the other length is written as `<em>`/`<strong>` tags: marked
 * applies CommonMark's rule of 3 to a nested run that can both open and close and then refuses the outer run. The run
 * stays `*`/`**` only where each edge joins the parent's or its written neighbour makes it one-sided; a second `*`
 * ancestor, an unknown neighbour or a deep tree gives tags, and so does a `*` ancestor of its own length (italic in
 * italic, from HTML), whose delimiter `*` would join into another run. `before`/`after`: what the writer puts there,
 * if known.
 */
function nestedAsTags(
  node: MarkNode,
  inner: string,
  delimiter: string,
  before: string | null,
  after: string | null,
): boolean {
  if (!STAR_MARKS.has(node.nodeName) || delimiter[0] !== "*") return false;
  const runs = starAncestors(node);
  if (runs === null || runs.length > 1) return true;
  const parent = runs[0];
  if (!parent) return false;
  if (starLength(parent) === starLength(node)) return true;
  const end = after ?? writtenNeighbour(node, true, parent);
  return (
    !oneSided(before ?? writtenNeighbour(node, false, parent), innerEdge(inner, delimiter, true)) ||
    !oneSided(end, innerEdge(inner, delimiter, false), true) ||
    (end === JOINED && sharesOpener(node, parent))
  );
}

/**
 * Whether another run of `node`'s length opens `parent` with it: marked reads `***a* b *c***`, a `*` run joined to each
 * of the parent's edges, as one run and keeps the inner `*`s as text. The second is then written as tags.
 */
function sharesOpener(node: TurndownDomNode, parent: TurndownDomNode): boolean {
  let first = parent.firstChild;
  for (let level = 0; first && isPlainSpan(first) && level < NESTED_DEPTH; level++) first = first.firstChild;
  return (
    !!first &&
    first !== node &&
    STAR_MARKS.has(first.nodeName) &&
    starLength(first) === starLength(node) &&
    writtenNeighbour(first, false, parent) === JOINED
  );
}

/** A highlight's trailing `=` run, each `=` followed by `<!---->`: the `==` reader closes only after a non-`=` (CCC #1624). */
function endEquals(inner: string): string {
  let end = inner.length;
  while (end > 0 && inner[end - 1] === "=") end--;
  return inner.slice(0, end) + `=${SEPARATOR}`.repeat(inner.length - end);
}

let highlightScanned = 0;
/** @internal Test-only: the characters `highlightStopsEarly`'s loops have read since load. */
export const highlightScannedChars = (): number => highlightScanned;

/**
 * @internal Whether the `==` reader could end a highlight early inside its written text `inner` (after `endEquals`): a
 * run of exactly two `=` its closer search does not pass over as an escape (CCC #1701). It does not skip code spans or
 * look at what follows the run, so it holds in some places the reader would not stop: there a highlight is still
 * written as tags, which read back the same.
 */
export function highlightStopsEarly(inner: string): boolean {
  for (let i = 0; i < inner.length; ) {
    highlightScanned++;
    if (inner[i] === "\\") {
      i += 2;
      continue;
    }
    if (inner[i] !== "=") {
      i++;
      continue;
    }
    let end = i;
    while (inner[end] === "=") end++;
    highlightScanned += end - i;
    if (end - i === 2) return true;
    i = end;
  }
  return false;
}

/**
 * `delimiter + content + delimiter`, with the breaks at either edge written outside as `<br>`; only breaks: the breaks.
 * Given the mark's `node`, a delimiter the reader would refuse there gets a `<!---->` boundary outside it (CCC #1603),
 * and a nested `*` run that would not read back is written as tags (CCC #1624), as is a highlight holding a `==` the
 * reader could take as its closer (CCC #1701).
 */
export function wrapMarkContent(content: string, delimiter: string, br: string, node?: MarkNode): string {
  return outsideEdgeBreaks(content, br, (inner, breakBefore, breakAfter) => {
    if (!inner.trim()) return "";
    if (delimiter === "==") {
      const ended = endEquals(inner);
      if (highlightStopsEarly(ended)) return `<mark>${inner}</mark>`;
      inner = ended;
    }
    const open =
      node &&
      !breakBefore &&
      !node.flankingWhitespace?.leading &&
      boundaryBefore(delimiter, neighbour(node, false), innerEdge(inner, delimiter, true));
    const close =
      node &&
      !breakAfter &&
      !node.flankingWhitespace?.trailing &&
      boundaryAfter(delimiter, innerEdge(inner, delimiter, false), neighbour(node, true));
    if (
      node &&
      nestedAsTags(
        node,
        inner,
        delimiter,
        breakBefore || open ? NEIGHBOUR.tagBefore : node.flankingWhitespace?.leading ? NEIGHBOUR.space : null,
        breakAfter || close ? NEIGHBOUR.tagAfter : node.flankingWhitespace?.trailing ? NEIGHBOUR.space : null,
      )
    ) {
      const tag = node.nodeName === "EM" || node.nodeName === "I" ? "em" : "strong";
      return `<${tag}>${inner}</${tag}>`;
    }
    return (open ? SEPARATOR : "") + delimiter + inner + delimiter + (close ? SEPARATOR : "");
  });
}

/** A paragraph's content with its edge breaks written as `<br>`; empty when it holds only breaks. */
export function blockEdgeBreaks(content: string, br: string): string {
  const { lead, inner, trail } = edgeBreaks(content, br);
  return inner.trim() ? "<br>".repeat(lead) + inner + "<br>".repeat(trail) : "";
}

const HEADING = /^H[1-6]$/;

/** Whether the break sits in a heading: its ancestors up to the first block Turndown has entered. */
function inHeading(node: MarkNode): boolean {
  for (let at = node.parentNode; at; at = at.parentNode) {
    if (at.nodeName && HEADING.test(at.nodeName)) return true;
    if (at.isBlock) return false;
  }
  return false;
}

export function installMarkEdgeBreakRules(service: MarkRuleTurndown): void {
  service.addRule("cccEmphasis", {
    filter: ["em", "i"],
    replacement: (content, node, options) =>
      node.isCode ? (content.trim() ? content : "") : wrapMarkContent(content, options.emDelimiter, options.br, node),
  });
  service.addRule("cccStrong", {
    filter: ["strong", "b"],
    replacement: (content, node, options) =>
      node.isCode ? (content.trim() ? content : "") : wrapMarkContent(content, options.strongDelimiter, options.br, node),
  });
  service.addRule("cccStrike", {
    filter: ["del", "s", "strike"],
    replacement: (content, node, options) =>
      node.isCode ? `~~${content}~~` : wrapMarkContent(content, "~~", options.br, node),
  });
  service.addRule("cccHighlight", {
    filter: ["mark"],
    replacement: (content, node, options) =>
      node.isCode ? `==${content}==` : wrapMarkContent(content, "==", options.br, node),
  });
  for (const tag of ["sup", "sub"]) {
    service.addRule(tag === "sup" ? "cccSup" : "cccSub", {
      filter: [tag],
      replacement: (content, node, options) =>
        node.isCode
          ? `<${tag}>${content}</${tag}>`
          : outsideEdgeBreaks(content, options.br, (inner) => `<${tag}>${inner}</${tag}>`),
    });
  }
  service.addRule("cccLineBreak", {
    filter: ["br"],
    replacement: (_content, node, options, previousNode) => {
      if (node.isCode) return "\n";
      if (inHeading(node)) return "<br>";
      return previousNode?.nodeName === "BR" ? "<br/>" : `${options.br}\n`;
    },
  });
}
