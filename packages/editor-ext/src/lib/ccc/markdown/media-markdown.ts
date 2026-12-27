/**
 * CCC #1594 — images, videos and iframes written so a Markdown read-back keeps their alt or label, source and title.
 * Fork-owned; installed in markdown/utils/turndown.utils.ts after `use()`, so each rule here wins over the upstream one
 * there (`image`, `video`, `iframeEmbed`), whose output shape it keeps.
 */
import { getBasename } from '../../markdown/utils/basename';
import {
  escapeLabel,
  escapeLinkTitle,
  safeDestination,
} from './literal-escape';

interface MediaRule {
  filter(node: Element): boolean;
  replacement(content: string, node: Element): string;
}

interface AddsRules {
  addRule(key: string, rule: MediaRule): unknown;
}

/** A `&` that starts a character reference, marked's pattern. */
const CHAR_REF_AMP = /&(?=(?:#\d{1,7}|#[Xx][0-9a-fA-F]{1,6}|\w+);)/g;

/**
 * A link label or alt on one line, escaped in full. marked unescapes `\[` and `\]` there before it reads the content, so
 * a `](` would form a nested link or image: its `(` is escaped too.
 */
const labelText = (text: string): string =>
  escapeLabel(text.replace(/[\r\n]+/g, ' ')).replace(/\\\]\(/g, '\\]\\(');

/**
 * An image's alt. Unlike a link label, marked joins the alt's unescaped text and keeps a reference's `&` raw in the
 * attribute, so `\&` would still be decoded there: each such `&` is written `&amp;`. It is decided on the source text
 * (`\_` splits a reference only until marked joins it) and held as a NUL, which no parsed attribute contains.
 */
const altText = (alt: string): string =>
  labelText(alt.replace(CHAR_REF_AMP, '\0')).split('\0').join('&amp;');

/** A source as Turndown's `filterLinkHref` writes an href (spaces, newlines, tabs, parens), then `safeDestination`. */
const destination = (src: string): string =>
  safeDestination(
    src
      .trim()
      .replace(/ /g, '%20')
      .replace(/\n/g, '%0A')
      .replace(/\t/g, '%09')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29'),
  );

export function installMediaRules(service: AddsRules): void {
  service.addRule('cccImage', {
    filter: (node) => node.nodeName === 'IMG',
    replacement: (_content, node) => {
      const src = node.getAttribute('src') || '';
      if (!src) return '';
      const title = node.getAttribute('title') || '';
      const titlePart = title ? ` "${escapeLinkTitle(title)}"` : '';
      return `![${altText(node.getAttribute('alt') || '')}](${destination(src)}${titlePart})`;
    },
  });
  service.addRule('cccVideo', {
    filter: (node) => node.nodeName === 'VIDEO',
    replacement: (_content, node) => {
      const src = node.getAttribute('src') || '';
      const name = node.getAttribute('aria-label') || getBasename(src) || src;
      return `[${labelText(name)}](${destination(src)})`;
    },
  });
  service.addRule('cccIframe', {
    filter: (node) => node.nodeName === 'IFRAME',
    replacement: (_content, node) => {
      const src = node.getAttribute('src') || '';
      return src ? `[${labelText(src)}](${destination(src)})` : '';
    },
  });
}
