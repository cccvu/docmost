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
 */
import { escapeHighlightOpeners } from "./highlight.marked";

interface EscapingTurndown {
  escape(text: string): string;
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

/** Wraps the service's text escape with the two literal escapes above. */
export function escapeLiteralDelimiters(service: EscapingTurndown): void {
  const base = service.escape.bind(service);
  service.escape = (text: string) => escapeTildes(escapeHighlightOpeners(base(text)));
}
