const ABSOLUTE_URL = /^[a-z][a-z\d+.-]*:/i;

/**
 * CCC #1080: the absolute URL "Copy link" puts on the clipboard. An internal link is relative to this site, so it is
 * prefixed with the origin; a same-page `#anchor` link (an imported page's table of contents writes these) is
 * prefixed with this page's URL too, or the copy would point at the site root. An external link, and an internal one
 * already absolute (`https://<this host>/s/…`), copies verbatim. `loc` is read when the user copies
 * (`window.location`), so a mark view that outlives a navigation copies the current page.
 */
export function copyLinkUrl(
  href: string,
  isInternal: boolean,
  loc: { origin: string; pathname: string },
): string {
  if (!isInternal || ABSOLUTE_URL.test(href)) return href;
  return href.startsWith("#")
    ? `${loc.origin}${loc.pathname}${href}`
    : `${loc.origin}${href}`;
}
