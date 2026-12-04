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
 *  - a toggle title (`withoutLiteralEscapes`): it is written inside a raw `<summary>` HTML block, which marked passes
 *    through without reading marks or unescaping, so an escape there would add a backslash on every round trip.
 */
import { escapeHighlightOpeners } from "./highlight.marked";

interface EscapingTurndown {
  escape(text: string): string;
}

/**
 * Escapes every `~` that is not already escaped, except a run at the very start followed by a space: that run cannot
 * open a strike, and it is what follows a URL whose trailing `~` marked's trim gave back to the text, so an escape
 * there would join the URL on the next export (`https://x.com/\~ b`). Linear: one pass.
 */
export function escapeTildes(text: string): string {
  if (!text.includes("~")) return text;
  let lead = 0;
  while (text[lead] === "~") lead++;
  if (lead > 0 && /\s/.test(text[lead] ?? "")) return text.slice(0, lead) + escapeTildes(text.slice(lead));
  let out = "";
  let backslashes = 0;
  for (const ch of text) {
    if (ch === "~" && backslashes % 2 === 0) out += "\\";
    backslashes = ch === "\\" ? backslashes + 1 : 0;
    out += ch;
  }
  return out;
}

/** marked 17's GFM `url` rule (its start, then the whole match from there), before the trailing-punctuation trim. */
const URL_START = /(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\/|www\./g;
const URL_AT = /(?:(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\/|www\.)(?:[a-zA-Z0-9-]+\.?)+[^\s<]*/y;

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

const suspended = new WeakSet<EscapingTurndown>();

/** Wraps the service's text escape with the two literal escapes above, outside bare URLs. */
export function escapeLiteralDelimiters(service: EscapingTurndown): void {
  const base = service.escape.bind(service);
  service.escape = (text: string) => {
    const escaped = base(text);
    if (suspended.has(service)) return escaped;
    return escapeOutsideUrls(escaped, (piece) => escapeTildes(escapeHighlightOpeners(piece)));
  };
}

/** Runs `convert` with the two literal escapes off (Turndown's own escape still runs): for raw-HTML contexts. */
export function withoutLiteralEscapes<T>(service: EscapingTurndown, convert: () => T): T {
  if (suspended.has(service)) return convert();
  suspended.add(service);
  try {
    return convert();
  } finally {
    suspended.delete(service);
  }
}
