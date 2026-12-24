import { extname, isAbsolute, posix, relative, sep } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyReply } from 'fastify';

/**
 * CCC SPA asset delivery — NOT upstream Docmost code (issue #309).
 *
 * Upstream registers `@fastify/static` bare (`{ root, wildcard: false }`), so every SPA asset goes out
 * uncompressed with @fastify/send's default `Cache-Control: public, max-age=0`: a full re-download of the
 * multi-MB hashed bundle on every navigation. This is the one
 * fork-owned place the client build's delivery policy lives; upstream's `static.module.ts` calls it at the
 * documented seam (#86) and keeps its own `window.CONFIG` injection and SPA fallback untouched.
 *
 * Vite emits every content-hashed file under `assets/` (safe to cache forever: a new build is a new URL) and
 * everything else (`index.html`, `locales/*.json`, `manifest.json`, icons) under a STABLE name, which must
 * revalidate on every use or a deploy would leave users on the old shell. The client build (the other half
 * of #309) also writes `.br` and `.gz` siblings next to each asset; this module serves them.
 *
 * The HTML document is the exception to "stable name = revalidate" (#409): every route that renders the
 * SPA — `/`, `/index.html` here, and every deep route through upstream's `*` fallback — sends the same
 * `no-store` policy, because the document is what the back/forward cache (bfcache) restores, and a
 * signed-in page holds authenticated content. `no-store` is the only cross-browser control for that (a
 * `pageshow` revalidation and `Clear-Site-Data` are not): Firefox and Safari never bfcache a no-store document, and
 * Chrome restores one only under its safe no-store rules (evicted on a cookie change for the URL, such as a logout
 * in another tab). Rationale: ADR 0020 (#409 amendment). An HTML
 * response that sets no `Cache-Control` of its own (the public share document) gets the same policy from
 * `response-headers.module.ts` (#715).
 */

/** A year, immutable: the browser never revalidates a content-hashed asset (RFC 8246). */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** Stable-name files: cacheable, but ALWAYS revalidated via the ETag @fastify/send emits (304 when fresh). */
export const REVALIDATE_CACHE_CONTROL = 'no-cache';
/**
 * HTML documents (#409): never stored, so never bfcache-restored outside Chrome's safe no-store rules (ADR 0020's
 * #409 amendment). Byte-identical to what upstream's `*` SPA fallback in `static.module.ts` sends — the spec pins the
 * two together so `/` and a deep route never drift apart.
 */
export const DOCUMENT_CACHE_CONTROL = 'no-cache, no-store, must-revalidate';

/**
 * Root icon paths a browser may probe but the client build never ships (its icons live under `/icons`). Left
 * to upstream's `*` fallback they would answer an image request with the 200 HTML shell.
 */
export const ABSENT_ROOT_ICON_PATHS = ['/favicon.svg', '/favicon.png'] as const;

/** Vite's content-hashed output directory (relative to the client dist root). */
const HASHED_DIR = 'assets';
const PRECOMPRESSED_SUFFIX = /\.(br|gz)$/;
const DOCUMENT_EXT = '.html';

/**
 * The policy, pure so it is unit-testable without HTTP. `filePath` is the RESOLVED path @fastify/send chose
 * (so it may be the `.br`/`.gz` sibling); the suffix is normalised away before the tests. An HTML document
 * is `no-store` wherever it sits — checked first, so the strictest policy wins. Anything else not provably
 * inside `<root>/assets/` — including a path outside the root — revalidates: the safe default.
 */
export function cacheControlFor(root: string, filePath: string): string {
  const rel = relative(root, filePath).replace(PRECOMPRESSED_SUFFIX, '');
  if (extname(rel).toLowerCase() === DOCUMENT_EXT) return DOCUMENT_CACHE_CONTROL;
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    return REVALIDATE_CACHE_CONTROL;
  }
  const [top, ...rest] = rel.split(sep);
  return top === HASHED_DIR && rest.length > 0
    ? IMMUTABLE_CACHE_CONTROL
    : REVALIDATE_CACHE_CONTROL;
}

/**
 * The `globIgnore` entry that keeps upstream's pristine index template off the route table: its path
 * relative to `root`, POSIX-separated, as the plugin's glob matches it. The seam passes the path it writes,
 * so a renamed template stays unroutable. A name with a glob metacharacter would match as a pattern
 * instead of literally, so it refuses boot rather than guess.
 */
export function templateGlobIgnore(root: string, indexTemplateFilePath: string): string {
  const rel = relative(root, indexTemplateFilePath).split(sep).join(posix.sep);
  if (!rel || /[*?[\]{}()!+@\\]/.test(rel)) {
    throw new Error(`registerClientStatic: unusable index template path ${JSON.stringify(rel)}`);
  }
  return rel;
}

/**
 * Registers `@fastify/static` for the client build at `root`. Option by option:
 *
 * - `wildcard: false` — upstream's choice, kept: one explicit route per file on disk, so anything that is
 *   NOT a file falls through to upstream's `app.get('*')` SPA fallback (with its no-store policy intact —
 *   the same `DOCUMENT_CACHE_CONTROL` the `/` and `/index.html` routes get here).
 * - `preCompressed: true` — negotiate `Accept-Encoding` and serve the `.br`/`.gz` sibling when it exists,
 *   with `Content-Encoding` set and the ORIGINAL file's content type; a file with no matching sibling is
 *   served as identity (never a 404). The negotiation happens per request, so `Vary` is mandatory (below).
 * - `globIgnore` — the siblings and the index template at `indexTemplateFilePath` (upstream's pristine copy
 *   of index.html, used to re-inject `window.CONFIG` on boot) are not routes of their own: `/x.js.br` must
 *   not be fetchable as a nameless octet stream, and the template must never be served in place of the
 *   injected index.
 * - `cacheControl: false` — belt-and-braces: `setHeaders` runs AFTER `reply.headers(sendHeaders)`, so the
 *   policy below wins either way, but with send's Cache-Control off there is never a second value to win
 *   against (ADR 0020). ETag, Last-Modified and Content-Length stay with send.
 * - `setHeaders(reply, filePath)` — receives the FastifyReply and the RESOLVED file path (the sibling when
 *   one was picked) and sets ONLY the Cache-Control from `cacheControlFor`, through the reply store. It runs
 *   only for a real file, so a missing asset keeps the fallback's document policy rather than caching a 200
 *   HTML shell for a year.
 *
 * `Vary: Accept-Encoding` comes from the plugin itself: with `preCompressed` it appends the token to every
 * file it serves (identity, a sibling, a 304 or a HEAD; never past a `*`), keeping any token already there
 * (a `Vary: Origin` from `@fastify/cors`, say). `client-static.spec.ts` pins it on every static route, so
 * turning `preCompressed` off, or a plugin version that stops adding it, goes red there.
 */
export async function registerClientStatic(
  instance: any,
  root: string,
  indexTemplateFilePath: string,
): Promise<void> {
  await instance.register(fastifyStatic, {
    root,
    wildcard: false,
    preCompressed: true,
    globIgnore: ['**/*.br', '**/*.gz', templateGlobIgnore(root, indexTemplateFilePath)],
    cacheControl: false,
    setHeaders(reply: FastifyReply, filePath: string) {
      reply.header('Cache-Control', cacheControlFor(root, filePath));
    },
  });

  // An explicit 404 beats the `*` fallback (find-my-way prefers a static route). The static plugin registers
  // one route per file on disk, so if the build ever ships one of these files, this duplicate route fails boot.
  for (const url of ABSENT_ROOT_ICON_PATHS) {
    instance.get(url, (_req: unknown, reply: any) =>
      reply.code(404).header('Cache-Control', REVALIDATE_CACHE_CONTROL).type('text/plain').send(''),
    );
  }
}
