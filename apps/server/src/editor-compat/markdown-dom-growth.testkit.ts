/**
 * CCC #1753 — counted work of the engine's Markdown write path, for the bare-URL pre-pass specs. Test-only
 * (`.testkit.ts`); loads only the built editor-ext and the jsdom and marked it loads.
 *
 * Two meters, both exact, so load cannot move them:
 * - index walks: every sibling jsdom's tree (symbol-tree) steps over to find a child's index, counted at
 *   `SymbolTreeNode.prototype.setCachedIndex`. An edit before or at a child makes the next index lookup walk from the
 *   first sibling, so one edit per child of a parent walks quadratically.
 * - URL reads: each call to marked's `Tokenizer.prototype.url`, and the characters it is handed.
 * Growth over n, 2n and 4n units, (c − b) / (b − a), is 2 for linear work and 4 for quadratic.
 */
import { createRequire } from 'node:module';
import { htmlToMarkdown } from '@docmost/editor-ext';
import { turndownJsdom } from './html-to-markdown';

export const MAX_GROWTH = 2.1;

/** (c − b) / (b − a): 2 for linear growth over n, 2n, 4n, 4 for quadratic; NaN when nothing grew. */
export const growth = (a: number, b: number, c: number): number => (b === a && c === b ? NaN : (c - b) / (b - a));

type SetCachedIndex = (this: object, parent: object, index: number) => void;
type UrlTokenizer = (this: object, src: string) => unknown;

// The jsdom Turndown loads through editor-ext (as `turndownJsdom`), then the symbol-tree that jsdom loads: two jsdom
// versions are installed, and each could bring its own.
const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
const fromTurndown = createRequire(fromEditorExt.resolve('@joplin/turndown/package.json'));
const fromJsdom = createRequire(fromTurndown.resolve('jsdom'));
const TREE_NODE = (fromJsdom('symbol-tree/lib/SymbolTreeNode') as { prototype: { setCachedIndex: SetCachedIndex } })
  .prototype;
const TOKENIZER = (fromEditorExt('marked') as { Tokenizer: { prototype: { url: UrlTokenizer } } }).Tokenizer.prototype;
if ((fromTurndown('jsdom') as { JSDOM: unknown }).JSDOM !== turndownJsdom()) {
  throw new Error('the metered jsdom is not the one turndownJsdom() returns');
}

/** The symbol-tree node jsdom keeps for a DOM node (its wrapper's impl, under the tree's symbol). */
function treeNodeOf(node: object): object {
  const own = (o: object, description: string): object | undefined => {
    const key = Object.getOwnPropertySymbols(o).find((s) => s.description === description);
    return key === undefined ? undefined : ((o as Record<symbol, object>)[key] ?? undefined);
  };
  const impl = own(node, 'impl');
  const treeNode = impl && own(impl, 'DOM SymbolTree');
  if (treeNode === undefined) throw new Error("jsdom's node layout changed: no impl or tree node found");
  return treeNode;
}

export interface Work {
  markdown: string;
  /** Siblings stepped over by jsdom's index lookups. */
  walks: number;
  urlCalls: number;
  urlChars: number;
}

/**
 * The engine path's conversion of `html` (Turndown on the one jsdom DOM, as `htmlToMarkdownReleasingDom`), counted;
 * `extra` runs on its DOM inside the count.
 */
export function countedWrite(html: string, extra?: (root: HTMLElement) => void): Work {
  const dom = new (turndownJsdom())(`<x-turndown id="turndown-root">${html}</x-turndown>`);
  const setCachedIndex = TREE_NODE.setCachedIndex;
  const url = TOKENIZER.url;
  const work = { walks: 0, urlCalls: 0, urlChars: 0 };
  try {
    const root = dom.window.document.getElementById('turndown-root')!;
    if (Object.getPrototypeOf(treeNodeOf(root)) !== TREE_NODE) {
      throw new Error("the metered SymbolTreeNode is not the one this DOM's nodes use");
    }
    root.cloneNode = () => root;
    TREE_NODE.setCachedIndex = function (this: object, parent: object, index: number) {
      work.walks++;
      return setCachedIndex.call(this, parent, index);
    };
    TOKENIZER.url = function (this: object, src: string) {
      work.urlCalls++;
      work.urlChars += src.length;
      return url.call(this, src);
    };
    extra?.(root);
    const markdown = htmlToMarkdown(root as unknown as string);
    return { markdown, ...work };
  } finally {
    TREE_NODE.setCachedIndex = setCachedIndex;
    TOKENIZER.url = url;
    dom.window.close();
  }
}

/**
 * `html(k)` converted for k = n, 2n and 4n, with each meter's growth and the counts at n. Throws when the index walk
 * meter saw nothing: every conversion here inserts nodes, so 0 means it is not wired to this jsdom.
 */
export function writeGrowth(html: (k: number) => string, n: number, extra?: (root: HTMLElement) => void) {
  const [a, b, c] = [n, 2 * n, 4 * n].map((k) => countedWrite(html(k), extra));
  if (a.walks === 0) throw new Error('the index walk meter counted nothing');
  return {
    walks: growth(a.walks, b.walks, c.walks),
    urlChars: growth(a.urlChars, b.urlChars, c.urlChars),
    at: [a, b, c].map(({ walks, urlCalls, urlChars }) => ({ walks, urlCalls, urlChars })),
    markdown: a.markdown,
  };
}
