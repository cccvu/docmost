/**
 * CCC #756 — marked 17's GFM `url` rule (its start, then the whole match from there), before the trailing-punctuation
 * trim. A hand copy: the editor-compat markdown-fidelity-literals spec pins marked's rule and checks the two agree.
 * Fork-owned; a leaf module, so the literal and the tag escapes share it without importing each other.
 */
export const URL_START = /(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\/|www\./g;
export const URL_AT = /(?:(?:[hH][tT][tT][pP][sS]?|[fF][tT][pP]):\/\/|www\.)(?:[a-zA-Z0-9-]+\.?)+[^\s<]*/y;
