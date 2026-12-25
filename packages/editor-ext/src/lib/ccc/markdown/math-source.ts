/**
 * CCC #1445 — a math formula's Markdown source as element text. The inverse of the export's Turndown escaping (a
 * backslash before ASCII punctuation, and `<…>` written as `&lt;…&gt;`), so the formula reads back as written; no other
 * entity is decoded. Then `&`, `<` and `>` are HTML-escaped, so the result is safe element text.
 */
export function mathSourceHtml(src: string): string {
  return src
    .replace(/\\([!-\/:-@\[-`{-~])|&(lt|gt);/g, (_m, p?: string, e?: string) => p ?? (e === "lt" ? "<" : ">"))
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
