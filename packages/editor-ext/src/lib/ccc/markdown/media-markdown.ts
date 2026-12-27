/**
 * CCC #1594 — images, videos and iframes written so a Markdown read-back keeps their alt or label, source and title.
 * Fork-owned; installed in markdown/utils/turndown.utils.ts after `use()`, so each rule here wins over the upstream one
 * there (`image`, `video`, `iframeEmbed`), whose output shape it keeps.
 */
import { getBasename } from '../../markdown/utils/basename';
import {
  CHAR_REF_BODY,
  encodeHref,
  escapeLabel,
  escapeParenListMarker,
  escapeLinkTitle,
  safeDestination,
  stockHref,
} from './literal-escape';

interface MediaRule {
  filter(node: Element): boolean;
  replacement(content: string, node: Element): string;
}

interface AddsRules {
  addRule(key: string, rule: MediaRule): unknown;
}

/** A `&` that starts a character reference, marked's pattern. */
const CHAR_REF_AMP = new RegExp(`&(?=${CHAR_REF_BODY})`, 'g');

/** A link label or alt on one line, escaped in full. */
const labelText = (text: string): string =>
  escapeLabel(text.replace(/[\r\n]+/g, ' '));

/**
 * An image's alt. Unlike a link label, marked joins the alt's unescaped text and keeps a reference's `&` raw in the
 * attribute, so `\&` would still be decoded there: each such `&` is written `&amp;`. It is decided on the source text
 * (`\_` splits a reference only until marked joins it) and held as a NUL, which no parsed attribute contains.
 */
const altText = (alt: string): string =>
  labelText(alt.replace(CHAR_REF_AMP, '\0')).split('\0').join('&amp;');

/** An image source as Turndown's `filterLinkHref` encodes an href (spaces, newlines, tabs, parens), then `safeDestination`. */
const imageDestination = (src: string): string => safeDestination(encodeHref(src.trim()));

/**
 * A video's or iframe's `[label](source)`, the source as the link rule writes an href; a source it drops (empty or
 * `javascript:`) leaves the label as plain text, as a link's does, where a leading `1)` could start a list.
 */
const mediaLink = (label: string, src: string): string => {
  const href = stockHref(src);
  return href ? `[${labelText(label)}](${safeDestination(href)})` : escapeParenListMarker(labelText(label));
};

export function installMediaRules(service: AddsRules): void {
  service.addRule('cccImage', {
    filter: (node) => node.nodeName === 'IMG',
    replacement: (_content, node) => {
      const src = node.getAttribute('src') || '';
      if (!src) return '';
      const title = node.getAttribute('title') || '';
      const titlePart = title ? ` "${escapeLinkTitle(title)}"` : '';
      return `![${altText(node.getAttribute('alt') || '')}](${imageDestination(src)}${titlePart})`;
    },
  });
  service.addRule('cccVideo', {
    filter: (node) => node.nodeName === 'VIDEO',
    replacement: (_content, node) => {
      const src = node.getAttribute('src') || '';
      const name = node.getAttribute('aria-label') || getBasename(src) || src;
      return mediaLink(name, src);
    },
  });
  service.addRule('cccIframe', {
    filter: (node) => node.nodeName === 'IFRAME',
    replacement: (_content, node) => {
      const src = node.getAttribute('src') || '';
      return src ? mediaLink(src, src) : '';
    },
  });
}
