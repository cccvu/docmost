/** CCC #1415, #1445 — text as HTML element text. Fork-owned; used by details.ts and math-source.ts. */

/** Text as an HTML parser reads it back: `&`, `<` and `>` as character references. */
export const escapeHtmlText = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
