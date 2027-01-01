/**
 * CCC #1603, #1624, #1700, #1701, #1706 — the mark rules (editor-ext `ccc/markdown/mark-edge-breaks.ts`) and the `_`
 * escape (`escapeSkippedUnderscores`, literal-escape.ts) stay linear, by operation count, never by time. CCC #1747,
 * #1799 — so do an ordered list's item numbers, to-dos included (`listItemIndexer`, list-item-index.ts).
 *
 * The count is every call the conversion makes to an accessor or method of its window's DOM prototypes (a string or
 * node list returned counts its length too), plus the characters the `_` escape's and `highlightStopsEarly`'s loops
 * read. Each row is converted at n, 2n and 4n units: the growth ratio (ops(4n) − ops(2n)) / (ops(2n) − ops(n)) is 2 for
 * linear work and 4 for quadratic. The count is exact, so load cannot move it.
 * Not counted: work inside built-in string, array and regex methods, and jsdom's internals.
 */
import { htmlToMarkdown } from '@docmost/editor-ext';
import {
  escapeSkippedUnderscores,
  skippedScannedChars,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/literal-escape';
import {
  highlightScannedChars,
  highlightStopsEarly,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/mark-edge-breaks';
import { turndownJsdom } from './html-to-markdown';

const MAX_GROWTH = 2.1;
const COUNTED_PROTOTYPES = ['Node', 'CharacterData', 'Text', 'Element', 'HTMLElement'];

type DomWindow = Window & typeof globalThis & Record<string, { prototype: object }>;

/** `fn()` with every accessor and method of `window`'s DOM prototypes counted into `ops`; restored when it returns. */
function counting<T>(window: DomWindow, ops: Map<string, number>, fn: () => T): T {
  const size = (result: unknown): number =>
    typeof result === 'string'
      ? result.length
      : result instanceof window.NodeList || result instanceof window.HTMLCollection
        ? result.length
        : 0;
  const add = (key: string, result: unknown) => ops.set(key, (ops.get(key) ?? 0) + 1 + size(result));
  const saved: Array<[object, string, PropertyDescriptor]> = [];
  try {
    for (const name of COUNTED_PROTOTYPES) {
      const proto = window[name].prototype;
      for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(proto))) {
        if (key === 'constructor' || !d.configurable) continue;
        const label = `${name}.${key}`;
        if (d.get) {
          const get = d.get;
          saved.push([proto, key, d]);
          Object.defineProperty(proto, key, {
            ...d,
            get() {
              const result = get.call(this);
              add(label, result);
              return result;
            },
          });
        } else if (typeof d.value === 'function') {
          const method = d.value as (...args: unknown[]) => unknown;
          saved.push([proto, key, d]);
          Object.defineProperty(proto, key, {
            ...d,
            value(this: unknown, ...args: unknown[]) {
              const result = method.apply(this, args);
              add(label, result);
              return result;
            },
          });
        }
      }
    }
    return fn();
  } finally {
    for (const [proto, key, d] of saved.reverse()) Object.defineProperty(proto, key, d);
  }
}

interface Count {
  markdown: string;
  dom: number;
  scanned: number;
  ops: Map<string, number>;
}

/** The engine path's conversion of `html`, counted; `extra` runs on its DOM inside the count. */
function count(html: string, extra?: (root: HTMLElement) => void): Count {
  const dom = new (turndownJsdom())(`<x-turndown id="turndown-root">${html}</x-turndown>`);
  try {
    const root = dom.window.document.getElementById('turndown-root')!;
    root.cloneNode = () => root;
    const ops = new Map<string, number>();
    const scannedChars = (): number => skippedScannedChars() + highlightScannedChars();
    const scannedBefore = scannedChars();
    const markdown = counting(dom.window as DomWindow, ops, () => {
      extra?.(root);
      return htmlToMarkdown(root as unknown as string);
    });
    const scanned = scannedChars() - scannedBefore;
    return { markdown, dom: [...ops.values()].reduce((a, b) => a + b, 0), scanned, ops };
  } finally {
    dom.window.close();
  }
}

/** (c − b) / (b − a): 2 for linear growth over n, 2n, 4n, 4 for quadratic; NaN when nothing grew. */
const growth = (a: number, b: number, c: number): number => (b === a && c === b ? NaN : (c - b) / (b - a));

/** Each counter's growth over `unit` repeated n, 2n and 4n times between `open` and `close` (default: a paragraph). */
function measure(unit: string, n: number, extra?: (root: HTMLElement) => void, [open, close] = ['<p>', '</p>']) {
  const [a, b, c] = [n, 2 * n, 4 * n].map((k) => count(`${open}${unit.repeat(k)}${close}`, extra));
  const perUnit = (key: string): number => ((b.ops.get(key) ?? 0) - (a.ops.get(key) ?? 0)) / n;
  return {
    markdown: a.markdown,
    dom: growth(a.dom, b.dom, c.dom),
    domPerUnit: (b.dom - a.dom) / n,
    scanned: growth(a.scanned, b.scanned, c.scanned),
    scannedPerUnit: (b.scanned - a.scanned) / n,
    /** The busiest counted operations per unit, for a failure message. */
    top: Object.fromEntries(
      [...b.ops.keys()]
        .map((key) => [key, perUnit(key)] as const)
        .sort((x, y) => y[1] - x[1])
        .slice(0, 6),
    ),
  };
}

const nest = (inner: string, depth: number): string => '<span>'.repeat(depth) + inner + '</span>'.repeat(depth);

describe('the mark rules and list numbers stay linear, by operation count (CCC #1706, #1747, #1799)', () => {
  // [name, unit, n, written output showing the rule under test ran, whether a counted string loop reads the unit]
  const ROWS: Array<[string, string, number, RegExp, boolean]> = [
    ['many marks between letters', 'q<strong>(a)</strong>', 400, /^q<!---->\*\*\(a\)\*\*<!---->q/, false],
    [
      'nested marks',
      'q<em>(<strong>(<s>(<mark>(a)</mark>)</s>)</strong>)</em>',
      200,
      /^q<!---->\*\(<strong>\(~~\(==\(a\)==\)~~\)<\/strong>\)\*<!---->q/,
      false,
    ],
    // Past 8 inline levels a bold or italic run is written as tags (CCC #1624).
    [
      'marks at the edge of nested spans',
      `q${nest('<strong>(a)</strong>', 20)}`,
      200,
      /^q<strong>\(a\)<\/strong>q/,
      false,
    ],
    // `neighbour` takes a following strike as its `~` (`siblingMark`), after a nested run (`writtenNeighbour`).
    ['a strike after a nested run', 'q<em>(a<strong>(b)</strong></em><s>(c)</s>', 200, /~~\(c\)~~/, false],
    [
      'a strike after a nested run, through spans',
      `q<em>(a${nest('<strong>(b)</strong>', 4)}</em>${nest('<s>(c)</s>', 4)}`,
      200,
      /~~\(c\)~~/,
      false,
    ],
    // A second run of the same length joined to the parent's opener is written as tags (`sharesOpener`).
    ['a shared opener', 'q <strong><em>a</em> b <em>c</em></strong> ', 200, /<em>c<\/em>/, false],
    [
      'a shared opener, through spans',
      `q <strong>${nest('<em>a</em>', 6)} b ${nest('<em>c</em>', 6)}</strong> `,
      200,
      /<em>c<\/em>/,
      false,
    ],
    ['an italic in an italic', 'q <em>(a <em>(b)</em> c)</em> ', 200, /<em>\(b\)<\/em>/, false],
    // Touching top-level `*` runs get a `<!---->` between them (`neighbour`, `siblingMark`, `starAncestors`).
    ['touching sibling runs', '<strong>a</strong><em>b</em>', 400, /^\*\*a\*\*<!---->\*b\*<!---->\*\*a\*\*/, false],
    [
      'touching sibling runs, nested and through spans',
      `${nest('<strong>a <em>b</em></strong>', 3)}${nest('<em>c</em>', 3)}`,
      200,
      /^\*\*a \*b\*\*\*<!---->\*c\*<!---->\*\*a/,
      false,
    ],
    // One highlight n units long whose `==` comes last: `highlightStopsEarly` reads it all, then writes tags.
    ['a long highlight holding ==', 'a=b ', 1_000, /^<mark>a=b a=b .*c==d<\/mark>$/, true],
    // One text node n units long: `escapeSkippedUnderscores` reads it in one pass.
    ['a long `_` run', '_', 1_500, /^\\_\\_/, true],
    ['`_` after `=` and backslashes', 'a _=_(_ \\\\_=_', 1_000, /^a \\_=\\_\(_ /, true],
    ['`_` at the edge of marks', 'a (==_<em>_(b)==_</em>_ ', 200, /\\==\\_<!---->\*/, true],
    // Each item's number is its list's start plus its index there, read once per list (CCC #1747).
    ['an ordered list', '<li><p>a</p></li>', 400, /^9\. a\n10\. a\n[\s\S]*\n408\. a$/, false],
    // A to-do in an ordered list (API content; the editor never writes one) is numbered the same way (CCC #1799). Under
    // 1000 items: the stock rule this replaced threw on a four-digit number, which would hide its growth.
    [
      'a to-do in an ordered list',
      '<li data-checked="false" data-type="taskItem"><label><input type="checkbox"><span></span></label><div><p>a</p></div></li>',
      200,
      /^1\. a\n\n2\. a\n\n[\s\S]*\n200\. a$/,
      false,
    ],
  ];

  // The HTML around a row's repeated units.
  const AROUND: Record<string, [string, string]> = {
    'a long highlight holding ==': ['<p><mark>', 'c==d</mark></p>'],
    'an ordered list': ['<ol start="9">', '</ol>'],
    'a to-do in an ordered list': ['<ol>', '</ol>'],
  };

  it.each(ROWS)('%s', (name, unit, n, written, scans) => {
    const m = measure(unit, n, undefined, AROUND[name]);
    const linear = m.dom <= MAX_GROWTH && (Number.isNaN(m.scanned) || m.scanned <= MAX_GROWTH);
    if (!linear) {
      throw new Error(`want each growth ratio <= ${MAX_GROWTH}, got ${JSON.stringify({ ...m, markdown: undefined })}`);
    }
    expect(m.domPerUnit).toBeGreaterThan(0);
    if (scans) expect(m.scannedPerUnit).toBeGreaterThan(0);
    expect(m.markdown).toMatch(written);
  });

  it('the measurement itself: a walk over every earlier sibling per node grows quadratically', () => {
    const everyEarlierSibling = (root: HTMLElement): void => {
      for (let node = root.firstChild!.firstChild; node; node = node.nextSibling) {
        for (let earlier = node.previousSibling; earlier; earlier = earlier.previousSibling);
      }
    };
    const [, unit, n] = ROWS[0];
    expect(measure(unit, n).dom).toBeLessThanOrEqual(MAX_GROWTH);
    expect(measure(unit, n, everyEarlierSibling).dom).toBeGreaterThan(3);
  });

  it('the measurement itself: an indexOf over the list children per item grows quadratically', () => {
    const indexOfEveryItem = (root: HTMLElement): void => {
      const list = root.firstElementChild!;
      for (let item = list.firstElementChild; item; item = item.nextElementSibling) {
        Array.prototype.indexOf.call(list.children, item);
      }
    };
    const [name, unit, n] = ROWS.find(([row]) => row === 'an ordered list')!;
    expect(measure(unit, n, undefined, AROUND[name]).dom).toBeLessThanOrEqual(MAX_GROWTH);
    expect(measure(unit, n, indexOfEveryItem, AROUND[name]).dom).toBeGreaterThan(3);
  });

  it('the measurement itself: the `_` escape over every prefix grows quadratically', () => {
    const scannedOver = (k: number): number => {
      const before = skippedScannedChars();
      for (let end = 1; end <= k; end++) escapeSkippedUnderscores('(_'.repeat(end));
      return skippedScannedChars() - before;
    };
    expect(growth(scannedOver(100), scannedOver(200), scannedOver(400))).toBeGreaterThan(3);
  });

  it('the measurement itself: `highlightStopsEarly` over every prefix grows quadratically', () => {
    const scannedOver = (k: number): number => {
      const before = highlightScannedChars();
      for (let end = 1; end <= k; end++) highlightStopsEarly('a='.repeat(end));
      return highlightScannedChars() - before;
    };
    expect(growth(scannedOver(100), scannedOver(200), scannedOver(400))).toBeGreaterThan(3);
  });
});
