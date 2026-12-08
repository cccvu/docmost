jest.mock('@sindresorhus/slugify', () => ({
  __esModule: true,
  default: (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, ''),
}));

import { readFileSync, realpathSync } from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { load } from 'cheerio';
import { Logger } from '@nestjs/common';
import { runImportFormat } from './import-prepass';

/**
 * wiki-v2 issue 1026 (GHSA-42h4-gpjh-8xhf): domutils 3.x `removeSubsets` is quadratic (an `includes` scan per node and
 * per ancestor, plus a `splice` per removal). cheerio's `.find()` reaches it through cheerio-select and css-select, and
 * the import pre-pass runs `.find()` over untrusted HTML: about 26 KB of nested `<div>`s around a `<figure>` with
 * thousands of `<p>` children ran the converter child into its 7 s deadline. The fix is domutils 4.1.0 only (ESM,
 * domhandler 6), and cheerio 1.2.0 needs domutils ^3, so the fork patches domutils@3.2.2 instead
 * (`patches/domutils@3.2.2.patch`, root package.json `pnpm.patchedDependencies`): a backport of fb55/domutils#2313
 * and the 4.1.0 single-node return. This spec pins that the patch is what loads, that its output is the old output,
 * and that the measured payload is fast through the real pre-pass. pnpm refuses an unused patch, so a domutils version
 * change fails the install and forces a revisit of this spec.
 */

interface DomNode {
  parent: DomNode | null;
}
type Helpers = {
  removeSubsets: (nodes: DomNode[]) => DomNode[];
  uniqueSort: (nodes: DomNode[]) => DomNode[];
};

/** The domutils copy `.find()` really uses: the one cheerio-select (and css-select) resolve, not this package's. */
function domutilsDirs() {
  const cheerioDir = realpathSync(
    path.dirname(require.resolve('cheerio/package.json')),
  );
  const fromCheerio = createRequire(path.join(cheerioDir, 'package.json'));
  const cheerioSelect = realpathSync(fromCheerio.resolve('cheerio-select'));
  const cssSelect = realpathSync(
    createRequire(cheerioSelect).resolve('css-select'),
  );
  const entries = [
    fromCheerio.resolve('domutils'),
    createRequire(cheerioSelect).resolve('domutils'),
    createRequire(cssSelect).resolve('domutils'),
  ].map((entry) => realpathSync(entry));
  // `<pkg>/lib/index.js` → `<pkg>`.
  return [
    ...new Set(entries.map((entry) => path.dirname(path.dirname(entry)))),
  ];
}

/** domutils 3.2.2's own `removeSubsets` and `uniqueSort` (lib/helpers.js, unpatched), the reference for the output. */
function referenceRemoveSubsets(nodes: DomNode[]): DomNode[] {
  let idx = nodes.length;
  while (--idx >= 0) {
    const node = nodes[idx];
    if (idx > 0 && nodes.lastIndexOf(node, idx - 1) >= 0) {
      nodes.splice(idx, 1);
      continue;
    }
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      if (nodes.includes(ancestor)) {
        nodes.splice(idx, 1);
        break;
      }
    }
  }
  return nodes;
}

function referenceUniqueSort(
  nodes: DomNode[],
  compare: (a: DomNode, b: DomNode) => number,
): DomNode[] {
  nodes = nodes.filter((node, i, arr) => !arr.includes(node, i + 1));
  nodes.sort(compare);
  return nodes;
}

/** A small deterministic PRNG (mulberry32), so a failure reproduces. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomHtml(rand: () => number, depth: number): string {
  let out = '';
  const children = Math.floor(rand() * 4);
  for (let i = 0; i < children; i++) {
    if (depth === 0 || rand() < 0.3) out += rand() < 0.5 ? 't' : '<br>';
    else out += `<div>${randomHtml(rand, depth - 1)}</div>`;
  }
  return out;
}

/** Every node of a random tree: elements and text, and now and then the root (which contains all of them). */
function randomTree(rand: () => number): DomNode[] {
  const $ = load(`<main>${randomHtml(rand, 6)}</main>`);
  const nodes: DomNode[] =
    rand() < 0.05 ? [$.root()[0] as unknown as DomNode] : [];
  const walk = (node: unknown) => {
    for (const child of ((node as { children?: unknown[] }).children ??
      []) as unknown[]) {
      nodes.push(child as DomNode);
      walk(child);
    }
  };
  walk($.root()[0]);
  return nodes;
}

function randomPick(rand: () => number, pool: DomNode[]): DomNode[] {
  const size = Math.floor(rand() * Math.min(pool.length * 2, 40));
  return Array.from(
    { length: size },
    () => pool[Math.floor(rand() * pool.length)],
  );
}

beforeAll(() => {
  Logger.overrideLogger(false);
});

describe('domutils@3.2.2 removeSubsets patch (wiki-v2 issue 1026, GHSA-42h4-gpjh-8xhf)', () => {
  const dirs = domutilsDirs();

  it('cheerio, cheerio-select and css-select all resolve one patched domutils', () => {
    expect(dirs).toHaveLength(1);
    const pkg = JSON.parse(
      readFileSync(path.join(dirs[0], 'package.json'), 'utf8'),
    );
    expect(pkg.version).toBe('3.2.2');
    // Both builds are patched: lib/ (CommonJS, what the server runs) and lib/esm/ (what a bundler picks).
    for (const file of ['lib/helpers.js', 'lib/esm/helpers.js']) {
      const source = readFileSync(path.join(dirs[0], file), 'utf8');
      expect(source).toContain('[ccc #1026]');
      expect(source).not.toContain('nodes.lastIndexOf(node');
      expect(source).not.toContain('nodes.includes(ancestor)');
      expect(source).not.toContain('arr.includes(node, i + 1)');
    }
  });

  it('the loaded removeSubsets never scans or splices the input', () => {
    const helpers: Helpers = require(path.join(dirs[0], 'lib/helpers.js'));
    const $ = load('<div><p><b>x</b></p><p>y</p></div>');
    const nodes = [
      ...$('b').toArray(),
      ...$('p').toArray(),
      ...$('p').toArray(),
    ] as unknown as DomNode[];
    const touched = new Set<PropertyKey>();
    const watched = new Proxy(nodes, {
      get(target, key, receiver) {
        touched.add(key);
        return Reflect.get(target, key, receiver);
      },
    });
    const out = helpers.removeSubsets(watched);
    expect(out).toBe(watched);
    const paragraphs = $('p').toArray() as unknown as DomNode[];
    expect(nodes).toHaveLength(paragraphs.length);
    paragraphs.forEach((p, i) => expect(nodes[i]).toBe(p));
    for (const scan of ['lastIndexOf', 'includes', 'indexOf', 'splice'])
      expect(touched.has(scan)).toBe(false);
  });

  it('gives the unpatched output, in the same order and in place, on 2,000 random inputs', () => {
    const helpers: Helpers = require(path.join(dirs[0], 'lib/helpers.js'));
    const { compareDocumentPosition } = require(
      path.join(dirs[0], 'lib/helpers.js'),
    ) as {
      compareDocumentPosition: (a: DomNode, b: DomNode) => number;
    };
    const compare = (a: DomNode, b: DomNode) => {
      const relative = compareDocumentPosition(a, b);
      return relative & 2 ? -1 : relative & 4 ? 1 : 0;
    };
    const rand = prng(1026);
    let nonTrivial = 0;
    for (let run = 0; run < 2000; run++) {
      const pool = randomTree(rand);
      const input = randomPick(rand, pool);
      const expected = referenceRemoveSubsets(input.slice());
      const actual = input.slice();
      const returned = helpers.removeSubsets(actual);
      expect(returned).toBe(actual);
      expect(actual.length).toBe(expected.length);
      actual.forEach((node, i) => expect(node).toBe(expected[i]));
      if (expected.length > 1 && expected.length < new Set(input).size)
        nonTrivial++;

      // A hole is skipped and the last copy of a node is kept, as `includes(node, i + 1)` did.
      const sparse = input.slice();
      if (sparse.length > 2) delete sparse[1];
      const sorted = helpers.uniqueSort(sparse.slice());
      const sortedExpected = referenceUniqueSort(sparse.slice(), compare);
      expect(sorted.length).toBe(sortedExpected.length);
      sorted.forEach((node, i) => expect(node).toBe(sortedExpected[i]));
    }
    // The generator really exercises removal (duplicates and nested members), not only pass-through.
    expect(nonTrivial).toBeGreaterThan(300); // 349 with this seed
  });

  it('runs the measured 26 KB payload through the zip pre-pass in well under the converter deadline', async () => {
    // 500 nested <div>s around a <figure> with 8,000 unclosed <p> children: import-formatter's `<figure>` filter
    // `.find()`s them, so removeSubsets sees 8,000 nodes 500 deep. Unpatched, this ran about 9 s on a laptop.
    const html =
      '<html><body>' + '<div>'.repeat(500) + '<figure>' + '<p>'.repeat(8000);
    expect(html.length).toBeGreaterThan(26_000);
    const started = performance.now();
    const out = await runImportFormat({
      html,
      zip: {
        currentFilePath: 'page.html',
        links: [],
        creatorId: 'user-1',
        sourcePageId: 'page-1',
        workspaceId: 'workspace-1',
        spaceSlug: 'eng',
      },
      maxChars: 1 << 30,
    });
    const elapsed = performance.now() - started;
    expect(out.html.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(1000);
  }, 120_000);
});
