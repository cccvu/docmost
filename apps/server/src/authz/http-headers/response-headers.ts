/**
 * CCC response-header policy — NOT upstream Docmost code (issue #319, #62, #37, #715).
 *
 * The header table, kept separate from the module that installs it so a test can assert the POLICY without
 * booting Fastify, and so adding a header is a one-line data change rather than a wiring change.
 */
import { DOCUMENT_CACHE_CONTROL } from './client-static';

/**
 * `Referrer-Policy` — why this value and not a stricter one.
 *
 * The leak this closes: a document URL is sent as the `Referer` of every request the page makes, and some
 * Docmost URLs are worth keeping off third-party origins — a public share is `/share/<key>/p/<slug>`, and a
 * public attachment carries its short-lived `?jwt=` token. The share key is NOT the capability (a published
 * page is addressed by its slug; its controls are unpublish and expiry — ADR 0032), but the URL still names
 * what was shared, so a page that loads or links to a third-party origin should not hand it over.
 * `strict-origin-when-cross-origin` reduces the cross-origin `Referer` to the bare origin.
 *
 * NOT `no-referrer`, deliberately. Two origin checks read these signals: the platform's `OriginCheckGuard`
 * (#510) and this engine's own in-process check (`authz/origin-check/`, #655). Under `no-referrer` a
 * same-origin form POST is sent with `Origin: null`, which both checks admit only alongside
 * `Sec-Fetch-Site: same-origin` or `none`, so a browser without Fetch Metadata would be refused; and both
 * hold a present `Referer` to the same "must be ours" rule when `Origin` is absent, a signal `no-referrer`
 * would strip. `strict-origin-when-cross-origin` keeps the full URL on same-origin requests, so it weakens
 * neither check; what `no-referrer` would additionally hide is the same-origin path, which the origin
 * already implies.
 *
 * This is defense in depth, not the sign-in fix. Modern browsers already default to this value; the header
 * makes it explicit for clients that do not, and states the intent for the next reader. The sign-in link token (the #815 `link_fallback` email)
 * is out of the URL entirely (#319) — a fragment is never sent in `Referer` at all.
 *
 * `Content-Security-Policy` — a baseline of two directives, not a full allowlist (wiki-v2 #37).
 *
 * `object-src 'none'` refuses plugin content (`<object>`/`<embed>`) and `base-uri 'none'` refuses an
 * injected `<base>` that would re-point every relative URL the page loads. Neither reaches a surface this
 * engine serves: the SPA, its editor packages, the Excalidraw and draw.io integrations and `index.html`
 * hold no `<object>`, `<embed>` or `<base>`. So the header ships enforcing, with no report-only phase.
 *
 * Set only when absent, like every row here, and that is load-bearing: the attachment route sends its own
 * CSP with `object-src 'self'`, because a browser's built-in PDF viewer renders an inline file as a plugin.
 * The same rule means that if `IFRAME` embedding is ever enabled with allowed origins, `main.ts`'s
 * frame-ancestors CSP is set first and this baseline is dropped on those responses (unused today).
 *
 * A full allowlist (`default-src`, `script-src`, `style-src`, `frame-src`, `font-src`, ...) is declined for
 * now, for these reasons:
 * - Scripts: upstream's `static.module.ts` injects an inline `<script>window.CONFIG=…</script>` into
 *   `index.html` at boot, so `script-src` would need a per-boot hash computed from a fork-owned hook (or
 *   `'unsafe-inline'`, which defeats it), kept in step with the share document's meta-tag rewrite.
 * - Styles: Mantine writes inline `style` attributes and `<style>` tags, so `style-src` needs
 *   `'unsafe-inline'`.
 * - Frames and fonts: the generic iframe embed accepts any URL (so `frame-src` would be `https:` anyway),
 *   draw.io loads `embed.diagrams.net`, and Excalidraw loads its fonts from its CDN by default.
 * The capped value would not justify the breakage risk across embeds, draw.io and Excalidraw.
 *
 * `X-Content-Type-Options: nosniff` — a browser never sniffs a response into another type, so an attachment
 * sent as `application/octet-stream` or `image/*` cannot be rendered as HTML or run as script. Browsers apply it
 * only to script and style loads (and to document sniffing); every script and style the engine serves carries its
 * exact type (`@fastify/static`: `.js`/`.mjs` application/javascript, `.css` text/css), and images, fonts,
 * media, wasm and JSON are not affected. The collab and socket.io upgrades bypass Fastify's `onSend` entirely.
 */
export const RESPONSE_SECURITY_HEADERS: ReadonlyArray<
  readonly [string, string]
> = [
  ['Referrer-Policy', 'strict-origin-when-cross-origin'],
  ['Content-Security-Policy', "object-src 'none'; base-uri 'none'"],
  ['X-Content-Type-Options', 'nosniff'],
] as const;

/**
 * The document cache policy for an HTML response that set none of its own (wiki-v2 #715). Every SPA document
 * is `no-store` (#409, `client-static.ts`): the static `/` and `/index.html` and upstream's `*` fallback set it
 * themselves, but the public share document (`ShareSeoController`, upstream) sends `text/html` with no
 * `Cache-Control`, which would leave it bfcache-eligible after an unpublish or expiry. Pure so a test can assert the
 * rule without HTTP; returns the value to set, or `undefined` to leave the response alone. A route that sets
 * its own `Cache-Control` keeps it.
 */
export function documentCacheControlFor(
  contentType: unknown,
  existingCacheControl: unknown,
): string | undefined {
  if (existingCacheControl) return undefined;
  const type = Array.isArray(contentType) ? contentType[0] : contentType;
  if (typeof type !== 'string' || !/^\s*text\/html\b/i.test(type))
    return undefined;
  return DOCUMENT_CACHE_CONTROL;
}
