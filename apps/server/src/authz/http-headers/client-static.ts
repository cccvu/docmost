import { extname, isAbsolute, relative, sep } from 'node:path';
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
 * Append-merges one member into a `Vary` field value, treating it as the list it is (RFC 9110 §12.5.5).
 * Pure so it is unit-testable without HTTP. The existing value is returned VERBATIM when the token is
 * already present (case-insensitively, whitespace-tolerant) or when `*` is a member (`*` already means
 * "everything"; rewriting what another plugin set is never our call). Fastify may hand a multi-valued
 * header back as an array; it is flattened in order.
 */
export function mergeVary(
  existing: string | string[] | number | undefined | null,
  token: string,
): string {
  const current = Array.isArray(existing) ? existing.join(', ') : String(existing ?? '');
  const members = current.split(',').map((m) => m.trim().toLowerCase()).filter(Boolean);
  if (members.length === 0) return token;
  if (members.includes('*') || members.includes(token.toLowerCase())) return current;
  return `${current}, ${token}`;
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
 * - `globIgnore` — the siblings and `index-template.html` (upstream's pristine copy of index.html, used to
 *   re-inject `window.CONFIG` on boot) are not routes of their own: `/x.js.br` must not be fetchable as a
 *   nameless octet stream, and the template must never be served in place of the injected index.
 * - `cacheControl: false` — belt-and-braces: `setHeaders` runs AFTER `reply.headers(sendHeaders)`, so the
 *   policy below wins either way, but with send's Cache-Control off there is never a second value to win
 *   against (ADR 0020). ETag, Last-Modified and Content-Length stay with send.
 * - `setHeaders(reply, filePath)` — receives the FastifyReply and the RESOLVED file path (the sibling when
 *   one was picked) and sets ONLY the Cache-Control from `cacheControlFor`, through the reply store. It runs
 *   only for a real file, so a missing asset keeps the fallback's document policy rather than caching a 200
 *   HTML shell for a year.
 *
 * `Vary: Accept-Encoding`: the plugin (≥ 10.1.0) itself appends a lower-case `vary: accept-encoding` to
 * every precompressed-route response, through the reply store, keeping any token already there (a
 * `Vary: Origin` from `@fastify/cors`, say). The `onSend` hook below stays as an idempotent backstop that
 * does not depend on that plugin behaviour: it append-merges (`mergeVary`) only when the token is missing,
 * so on 10.1+ it leaves the plugin's value verbatim. It is added on the instance the seam passes in
 * (Docmost's root, so it RUNS for every response, a sub-microsecond property test) and ACTS only for
 * @fastify/static's per-file routes — recognised by the `config.file` it stamps on each route it registers
 * (`setUpHeadAndGet`) — never for API routes or the `*` fallback. The hook is added BEFORE the plugin is
 * registered on purpose: a route context snapshots the instance hooks when avvio runs its `after`, and
 * although in the Nest boot that happens at `ready()` (so the order is not load-bearing today — the
 * spec's mutation check confirms both orders pass), adding it first keeps the guarantee independent of
 * avvio scheduling should this ever be called on an instance that is already loading.
 */
export async function registerClientStatic(instance: any, root: string): Promise<void> {
  instance.addHook(
    'onSend',
    (request: any, reply: any, payload: unknown, done: (err: Error | null, payload?: unknown) => void) => {
      if (request?.routeOptions?.config?.file) {
        reply.header('Vary', mergeVary(reply.getHeader('Vary'), 'Accept-Encoding'));
      }
      done(null, payload);
    },
  );

  await instance.register(fastifyStatic, {
    root,
    wildcard: false,
    preCompressed: true,
    globIgnore: ['**/*.br', '**/*.gz', 'index-template.html'],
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
