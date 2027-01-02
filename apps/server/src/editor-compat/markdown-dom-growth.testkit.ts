/**
 * CCC #1753 — counted work of the engine's Markdown writer, `htmlToMarkdownReleasingDom`, for the bare-URL pre-pass
 * specs. Test-only (`.testkit.ts`); loads only the built editor-ext and the jsdom and marked it loads.
 *
 * Two meters, both exact, so load cannot move them:
 * - index walks: every sibling jsdom's tree (symbol-tree) steps over to find a child's index, counted at
 *   `SymbolTreeNode.prototype.setCachedIndex`. An edit before or at a child makes the next index lookup walk from the
 *   first sibling, so one edit per child of a parent walks quadratically.
 * - URL reads: each call to marked's `Tokenizer.prototype.url`, and the characters it is handed.
 * Growth is `growth` (string-work.testkit.ts) over n, 2n and 4n units.
 */
import { createRequire } from 'node:module';
import { htmlToMarkdownReleasingDom, turndownJsdom } from './html-to-markdown';
import { growth, withPatches } from './string-work.testkit';

// The jsdom Turndown loads through editor-ext (as `turndownJsdom`), then the symbol-tree that jsdom loads: two jsdom
// versions are installed, and each could bring its own.
const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
const fromTurndown = createRequire(fromEditorExt.resolve('@joplin/turndown/package.json'));
const fromJsdom = createRequire(fromTurndown.resolve('jsdom'));
const TREE_NODE = (fromJsdom('symbol-tree/lib/SymbolTreeNode') as { prototype: object }).prototype;
const TOKENIZER = (fromEditorExt('marked') as { Tokenizer: { prototype: object } }).Tokenizer.prototype;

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

// The writer parses with `turndownJsdom()`, so a DOM from it shows which SymbolTreeNode the writer's nodes use.
const probe = new (turndownJsdom())('<p></p>');
try {
  if (Object.getPrototypeOf(treeNodeOf(probe.window.document.body)) !== TREE_NODE) {
    throw new Error("the metered SymbolTreeNode is not the one turndownJsdom()'s nodes use");
  }
} finally {
  probe.window.close();
}

export interface Work {
  markdown: string;
  /** Siblings stepped over by jsdom's index lookups. */
  walks: number;
  urlCalls: number;
  urlChars: number;
}

/** `htmlToMarkdownReleasingDom(html)`, counted; `extra(html)` runs inside the count first. */
export function countedWrite(html: string, extra?: (html: string) => void): Work {
  const work = { walks: 0, urlCalls: 0, urlChars: 0 };
  const markdown = withPatches(
    [
      [
        TREE_NODE,
        'setCachedIndex',
        (setCachedIndex) =>
          function (this: object, ...args: unknown[]) {
            work.walks++;
            return setCachedIndex.apply(this, args);
          },
      ],
      [
        TOKENIZER,
        'url',
        (url) =>
          function (this: object, src: string) {
            work.urlCalls++;
            work.urlChars += src.length;
            return url.call(this, src);
          },
      ],
    ],
    () => {
      extra?.(html);
      return htmlToMarkdownReleasingDom(html);
    },
  );
  return { markdown, ...work };
}

/**
 * `html(k)` converted for k = n, 2n and 4n, with each meter's growth and the counts at n. Throws when the index walk
 * meter saw nothing: every conversion here inserts nodes, so 0 means it is not wired to this jsdom.
 */
export function writeGrowth(html: (k: number) => string, n: number, extra?: (html: string) => void) {
  const [a, b, c] = [n, 2 * n, 4 * n].map((k) => countedWrite(html(k), extra));
  if (a.walks === 0) throw new Error('the index walk meter counted nothing');
  return {
    walks: growth([a.walks, b.walks, c.walks]),
    urlChars: growth([a.urlChars, b.urlChars, c.urlChars]),
    at: [a, b, c].map(({ walks, urlCalls, urlChars }) => ({ walks, urlCalls, urlChars })),
    markdown: a.markdown,
  };
}
