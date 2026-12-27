import { escapeHtmlText } from "./html-text";

/**
 * CCC #1445 — a math formula's Markdown source as element text. The inverse of the export's escaping (`escapeLabel`: a
 * backslash before ASCII punctuation, and `<` or `>` written as `&lt;` or `&gt;`), so the formula reads back as written;
 * no other entity is decoded. Then `&`, `<` and `>` are HTML-escaped, so the result is safe element text.
 */
export function mathSourceHtml(src: string): string {
  return escapeHtmlText(
    src.replace(/\\([!-\/:-@\[-`{-~])|&(lt|gt);/g, (_m, p?: string, e?: string) => p ?? (e === "lt" ? "<" : ">")),
  );
}
