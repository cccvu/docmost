/**
 * wiki-v2 issue 1053 — an imported page's anchors: its headings and paragraphs get ids a link can scroll to, and its
 * `#fragment` links point at them.
 *
 * Fork-owned; pure (no Nest, no logging, no I/O). Runs in the converter child: `applyImportAnchors` from the import
 * pre-pass (import-prepass.ts `normalizeStage`, so every single-file import and every zip page, after its
 * `formatImportHtml`), `targetIdFor` from the cross-page link resolution (internal-link-path.ts `resolveInternalLink`).
 *
 * Why the ids look like this:
 *   - The editor keeps a heading's or paragraph's id only from `data-id` (UniqueID), so a source `id` is copied there.
 *   - The client scrolls to `location.hash`, which the browser percent-encodes when it is not ASCII, and builds
 *     `[id="…"]` selectors from it, so every id we assign is ASCII from `[A-Za-z0-9_.:-]`: diacritics are folded, and
 *     what still does not fit (CJK, quotes, spaces, over 120 characters) becomes `u-<hash>` (FNV-1a, base 36).
 *   - A heading renders its id as a DOM `id`, so every assigned id starts with `anchor-`; no client element uses that
 *     prefix (a heading "Mention" never becomes `id="mention"`).
 *   - An id of the editor's own form (12 lowercase letters) and an id this pass already assigned (`anchor-…`) are
 *     kept verbatim, so a page exported from the editor, or imported once already, keeps its ids and its links.
 *   - `targetIdFor` is the one rule for both sides, so a link from another page (`Other.html#f`) computes the id the
 *     target page gives `f`, with no shared state, whenever `f` is the target's source id or its heading slug.
 *
 * The pass is idempotent: a second run keeps every id (each is now a `data-id`) and every link it rewrote.
 */
import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';

const PREFIX = 'anchor-';
/** What an id body may be: ASCII only, safe inside a `[id="…"]` selector and unchanged by `location.hash`. */
const SAFE_BODY = /^[A-Za-z0-9_.:-]{1,120}$/;
/** The editor's own id form (`generateNodeId`): kept verbatim. */
const EDITOR_ID = /^[a-z]{12}$/;
/** An id this pass assigned already: kept verbatim. */
const ASSIGNED_ID = /^anchor-[A-Za-z0-9_.:-]{1,120}$/;
/** An existing `data-id` a link may point at (anything else is kept on its element, but never linked to). */
const LINKABLE_ID = /^[A-Za-z0-9_.:-]{1,127}$/;
/** The elements whose ids survive conversion (UniqueID's heading and paragraph types). */
const ID_ELEMENTS = 'h1, h2, h3, h4, h5, h6, p';
const HEADING = /^h[1-6]$/;

/** FNV-1a (32-bit) over UTF-16 code units. */
function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * The id body for `raw` (a source id, a fragment or a slug): `raw` itself when it is safe, else `raw` with its
 * diacritics folded when that is safe, else `u-<hash of raw>`. Deterministic, so every page computes the same body.
 */
export function anchorIdFor(raw: string): string {
  if (SAFE_BODY.test(raw)) return raw;
  const folded = raw.normalize('NFD').replace(/\p{M}/gu, '');
  if (SAFE_BODY.test(folded)) return folded;
  return `u-${fnv1a32(raw.normalize('NFC')).toString(36)}`;
}

/** The id an element with the source id `raw` gets, and the id a link to `#raw` on another page points at. */
export function targetIdFor(raw: string): string {
  return EDITOR_ID.test(raw) || ASSIGNED_ID.test(raw) ? raw : PREFIX + anchorIdFor(raw);
}

/**
 * GitHub's heading slug: lower case, punctuation removed (letters, marks, numbers, `_`, `-` and spaces kept), each
 * space a hyphen. Whitespace runs are collapsed first (an HTML heading renders them as one space).
 */
export function githubSlug(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/** A link fragment as text: percent-decoded, or the raw text when its escapes are malformed. */
export function decodeFragment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Gives the page's headings and paragraphs their anchor ids and points its same-page `#…` links at them.
 *
 * 1. Explicit ids, in document order, on `h1–h6`/`p` only: an existing `data-id` is kept; an `id` becomes
 *    `targetIdFor(id)` in `data-id`. A later element whose id is taken loses it (the editor gives it a random one).
 * 2. Headings with neither get `targetIdFor(slug)` (`anchor-<slug>`, or the slug itself when it is of the editor's
 *    own form or already assigned), deduplicated GitHub's way (`-1`, `-2`, …) past every id in use.
 * 3. Every `href="#…"` link is marked internal (it scrolls in place, never opens `https://#…`) and points at the
 *    element whose source id is the fragment, else the heading whose slug is the fragment's slug, else at
 *    `targetIdFor(fragment)` (no element: a click does nothing).
 */
export function applyImportAnchors($: CheerioAPI): void {
  const $root = $.root();
  const used = new Set<string>();
  /** A source id (or a kept `data-id`) → the id its element has now. First wins. */
  const byId = new Map<string, string>();
  /** A heading slug (with its dedupe suffix) → the id its heading has now. */
  const bySlug = new Map<string, string>();
  const link = (key: string, id: string) => {
    if (!byId.has(key)) byId.set(key, id);
  };

  const slugless: Element[] = [];
  for (const el of $root.find(ID_ELEMENTS).toArray() as Element[]) {
    const attribs = el.attribs;
    const dataId = attribs['data-id'];
    const sourceId = attribs.id;
    if (dataId) {
      if (!used.has(dataId)) {
        used.add(dataId);
        if (LINKABLE_ID.test(dataId)) {
          link(dataId, dataId);
          if (sourceId) link(sourceId, dataId);
        }
        continue;
      }
      delete attribs['data-id']; // a later duplicate: treated as if it had none
    }
    if (sourceId) {
      const id = targetIdFor(sourceId);
      if (used.has(id)) continue;
      used.add(id);
      attribs['data-id'] = id;
      link(sourceId, id);
      link(id, id);
    } else if (HEADING.test(el.tagName)) {
      slugless.push(el);
    }
  }

  const nextSuffix = new Map<string, number>();
  for (const el of slugless) {
    const slug = githubSlug($(el).text());
    if (!slug) continue;
    let n = nextSuffix.get(slug) ?? 0;
    let candidate = n === 0 ? slug : `${slug}-${n}`;
    while (bySlug.has(candidate) || used.has(targetIdFor(candidate))) candidate = `${slug}-${++n}`;
    nextSuffix.set(slug, n + 1);
    // `targetIdFor`, the rule a link from another page computes for `#<slug>`: a slug of the editor's own form
    // (`installation`, 12 lowercase letters) or of an assigned id stays verbatim on both sides.
    const id = targetIdFor(candidate);
    used.add(id);
    bySlug.set(candidate, id);
    el.attribs['data-id'] = id;
  }

  for (const el of $root.find('a[href]').toArray() as Element[]) {
    const href = el.attribs.href;
    if (!href.startsWith('#')) continue;
    el.attribs['data-internal'] = 'true';
    const fragment = decodeFragment(href.slice(1));
    if (!fragment) continue;
    const id = byId.get(fragment) ?? bySlug.get(githubSlug(fragment)) ?? targetIdFor(fragment);
    el.attribs.href = `#${id}`;
  }
}
