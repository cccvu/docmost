/**
 * wiki-v2 issue 1032 — the archive paths one imported page links to, read without building a DOM.
 *
 * Fork-owned. The link rewrite (`rewriteInternalLinksToMentionHtml`, run in the converter child) looks each `<a href>`
 * up in the archive's page map. Sending the whole map with every page would copy it once per page (O(pages²) over an
 * import), so the engine sends only the entries this page's links can resolve to. This collects them: every `href`
 * attribute value in the HTML, decoded exactly as the parser decodes it (entities, NUL, newlines: parse5's own
 * tokenizer), resolved with the rewrite's own `resolveInternalLinkPath`, de-duplicated.
 *
 * Linear: two passes of parse5's tokenizer (no tree, no regex). Only `parse5` and `path` are loaded, so either side
 * can call it.
 *
 * Coverage. The rewrite reads `href` from elements of the DOM the parser builds, and the parser decides where markup
 * is raw text (`<script>`, `<style>`, `<textarea>`, ... in HTML content, but not inside `<svg>`/`<math>` or where
 * `<select>` drops the tag). One pass switches the tokenizer's text modes the same way, with a small model of foreign
 * content (`<svg>`/`<math>`, their HTML integration points, the start tags that leave foreign content) and of
 * `<select>`; a second pass never switches. Collecting MORE than the rewrite reads is harmless (a few extra map
 * entries); a link both passes miss (only on contrived markup that the model gets wrong) stays a plain link instead
 * of becoming a mention: never a security or availability matter, the map only names pages of the same import. Every `href` is collected, whatever its element: the formatters before
 * the rewrite only move or copy existing `href` values.
 */
import { Tokenizer, TokenizerMode, type TokenHandler, type Token } from 'parse5';
import { resolveInternalLinkPath } from './internal-link-path';

type Frame = 'svg' | 'math' | 'html-in-foreign';

const RCDATA_TAGS = new Set(['textarea', 'title']);
// `noscript` is raw text because cheerio parses with scripting enabled.
const RAWTEXT_TAGS = new Set(['style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
// Start tags that end foreign content (parse5 `foreignContent.causesExit`, the HTML standard's list).
const EXITS_FOREIGN = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt', 'em', 'embed', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li', 'listing', 'menu', 'meta', 'nobr', 'ol', 'p', 'pre', 'ruby', 's',
  'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var',
]);
const SVG_HTML_POINTS = new Set(['foreignobject', 'desc', 'title']);
const MATH_TEXT_POINTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);

function attr(token: Token.TagToken, name: string): string | undefined {
  for (const a of token.attrs) if (a.name === name) return a.value;
  return undefined;
}

/**
 * Every `href` value in `html`, as the parser decodes attribute values (in document order; duplicates kept). Two
 * tokenizer passes: one that follows the parser's text modes (`modelled`), and one that never leaves the data state,
 * which also sees the links the model would misplace inside raw text (a `<style>` the parser ignores, say).
 */
export function collectHrefValues(html: string): string[] {
  return collectAttributeValues(html, HREF);
}

const HREF: ReadonlySet<string> = new Set(['href']);

/**
 * Every value of an attribute named in `names`, read the same way (`collectHrefValues` is this with `href`): the
 * attachment pass's candidate subset (attachment-refs.ts) reads `src`, `href`, `data-src` and `data-attachment-url`.
 */
export function collectAttributeValues(html: string, names: ReadonlySet<string>): string[] {
  const modelled = attrPass(true, names);
  const plain = attrPass(false, names);
  modelled.write(html, true);
  plain.write(html, true);
  return [...modelled.values, ...plain.values];
}

/**
 * `collectAttributeValues`, fed to the tokenizers `sliceChars` characters at a time with a turn of the event loop
 * between slices, for the engine's main thread: the same values (parse5's tokenizer resumes a token cut by a slice
 * boundary, as its streaming parser does), and no single synchronous run longer than one slice.
 */
export async function collectAttributeValuesSliced(
  html: string,
  names: ReadonlySet<string>,
  sliceChars = 64 * 1024,
): Promise<string[]> {
  const modelled = attrPass(true, names);
  const plain = attrPass(false, names);
  for (let at = 0; ; at += sliceChars) {
    const last = at + sliceChars >= html.length;
    const slice = html.slice(at, at + sliceChars);
    modelled.write(slice, last);
    plain.write(slice, last);
    if (last) break;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return [...modelled.values, ...plain.values];
}

function attrPass(
  modelled: boolean,
  names: ReadonlySet<string>,
): { values: string[]; write: (chunk: string, last: boolean) => void } {
  const hrefs: string[] = [];
  // In `<select>` the parser ignores every start tag but a few (`<style>`, `<noscript>`, `<svg>` are dropped).
  let inSelect = false;
  // Open foreign-content frames: `svg`/`math` elements and the HTML integration points inside them.
  const frames: { kind: Frame; tag: string }[] = [];
  const inForeign = () => frames.length > 0 && frames[frames.length - 1].kind !== 'html-in-foreign';

  const onStartTag = (token: Token.TagToken): void => {
    for (const a of token.attrs) if (names.has(a.name)) hrefs.push(a.value);
    if (!modelled) return;
    const tag = token.tagName;
    if (inSelect && !inForeign()) {
      if (tag === 'script') tokenizer.state = TokenizerMode.SCRIPT_DATA;
      if (tag === 'input' || tag === 'keygen' || tag === 'select' || tag === 'template') inSelect = false;
      if (tag !== 'textarea') return;
      inSelect = false; // a <textarea> closes the select and is then read as text (below)
    }
    if (inForeign()) {
      const top = frames[frames.length - 1];
      const leaves = EXITS_FOREIGN.has(tag) || (tag === 'font' && token.attrs.some((a) => ['color', 'size', 'face'].includes(a.name)));
      if (leaves) {
        while (frames.length > 0 && frames[frames.length - 1].kind !== 'html-in-foreign') frames.pop();
      } else {
        const point =
          (top.kind === 'svg' && SVG_HTML_POINTS.has(tag)) ||
          (top.kind === 'math' && MATH_TEXT_POINTS.has(tag)) ||
          (top.kind === 'math' &&
            tag === 'annotation-xml' &&
            ['text/html', 'application/xhtml+xml'].includes((attr(token, 'encoding') ?? '').toLowerCase()));
        // `<svg>` directly in MathML `<annotation-xml>` is an SVG element; anything else keeps the namespace.
        const kind: Frame = point ? 'html-in-foreign' : tag === 'svg' && top.tag === 'annotation-xml' ? 'svg' : top.kind;
        if (!token.selfClosing) frames.push({ kind, tag });
        tokenizer.inForeignNode = inForeign();
        return;
      }
    }
    // HTML content.
    if (tag === 'select') {
      inSelect = true;
    } else if (tag === 'svg' || tag === 'math') {
      if (!token.selfClosing) frames.push({ kind: tag, tag });
    } else if (RCDATA_TAGS.has(tag)) {
      tokenizer.state = TokenizerMode.RCDATA;
    } else if (RAWTEXT_TAGS.has(tag)) {
      tokenizer.state = TokenizerMode.RAWTEXT;
    } else if (tag === 'script') {
      tokenizer.state = TokenizerMode.SCRIPT_DATA;
    } else if (tag === 'plaintext') {
      tokenizer.state = TokenizerMode.PLAINTEXT;
    }
    tokenizer.inForeignNode = inForeign();
  };

  const onEndTag = (token: Token.TagToken): void => {
    if (!modelled) return;
    const tag = token.tagName;
    if (tag === 'select') inSelect = false;
    if (inForeign() && (tag === 'p' || tag === 'br')) {
      // `</p>` and `</br>` leave foreign content, as the start tags in EXITS_FOREIGN do
      while (frames.length > 0 && frames[frames.length - 1].kind !== 'html-in-foreign') frames.pop();
      tokenizer.inForeignNode = inForeign();
      return;
    }
    for (let i = frames.length - 1; i >= 0; i--) {
      if (frames[i].tag === tag) {
        frames.length = i;
        break;
      }
    }
    tokenizer.inForeignNode = inForeign();
  };

  const noop = () => undefined;
  const handler: TokenHandler = {
    onComment: noop,
    onDoctype: noop,
    onStartTag,
    onEndTag,
    onEof: noop,
    onCharacter: noop,
    onNullCharacter: noop,
    onWhitespaceCharacter: noop,
  };
  // The handlers above read `tokenizer` only while `write` runs, after this line.
  const tokenizer = new Tokenizer({}, handler);
  return { values: hrefs, write: (chunk, last) => tokenizer.write(chunk, last) };
}


/**
 * The archive paths the page at `currentFilePath` links to: each `href` in `html` resolved with
 * `resolveInternalLinkPath` (null ones dropped), de-duplicated, in first-seen order. The engine keeps the ones that
 * are pages in the archive (`filePathToPageMetaMap`) and sends that subset with the page.
 */
export function collectLinkTargets(html: string, currentFilePath: string): string[] {
  const seen = new Set<string>();
  for (const raw of collectHrefValues(html)) {
    const resolved = resolveInternalLinkPath(raw, currentFilePath);
    if (resolved !== null) seen.add(resolved);
  }
  return [...seen];
}

/** What a link target page is, as the rewrite reads it (`filePathToPageMetaMap`'s values). */
export interface ImportLinkMeta {
  id: string;
  title: string;
  slugId: string;
}

/**
 * The page-map entries one page needs: its link targets that are pages. What the engine sends as `zip.links`; the
 * rewrite's output with this subset is identical to its output with the whole map (import-prepass.spec.ts).
 */
export function linkTargetsSubset(
  html: string,
  currentFilePath: string,
  filePathToPageMetaMap: ReadonlyMap<string, ImportLinkMeta>,
): Array<[string, ImportLinkMeta]> {
  const out: Array<[string, ImportLinkMeta]> = [];
  for (const target of collectLinkTargets(html, currentFilePath)) {
    const meta = filePathToPageMetaMap.get(target);
    if (meta) out.push([target, meta]);
  }
  return out;
}
