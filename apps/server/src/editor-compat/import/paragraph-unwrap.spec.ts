import { load, type Cheerio, type CheerioAPI } from 'cheerio';
import { unwrapNodeFromParagraphs, unwrapScanStats } from './paragraph-unwrap';

/**
 * wiki-v2 issue 1032: `unwrapFromParagraph` (import-formatter.ts → paragraph-unwrap.ts) costs O(1) per move and
 * produces exactly upstream's output.
 */

// Upstream's `unwrapFromParagraph`, verbatim (before wiki-v2 issue 1032), as the reference.
function upstreamUnwrap($: CheerioAPI, $node: Cheerio<any>) {
  const processedWrappers = new Set<any>();
  let $wrapper = $node.closest('p, a');
  while ($wrapper.length) {
    const wrapperElement = $wrapper.get(0);
    if (processedWrappers.has(wrapperElement)) {
      break;
    }
    processedWrappers.add(wrapperElement);
    const hasOnlyTargetNode =
      $wrapper.contents().filter((_, el) => {
        const $el = $(el);
        if (el.nodeType === 3 && !$el.text().trim()) {
          return false;
        }
        return !$el.is($node) && !$node.is($el);
      }).length === 0;
    if (hasOnlyTargetNode) {
      $wrapper.replaceWith($node);
    } else {
      $wrapper.before($node);
    }
    $wrapper = $node.closest('p, a');
  }
}

type Unwrap = ($: CheerioAPI, $node: Cheerio<any>) => void;

/** What the import pre-pass does around each call: replace some nodes first, drop some links, then unwrap. */
function processLikeAttachments(html: string, unwrap: Unwrap): string {
  const $ = load(html);
  for (const el of $('img').toArray()) {
    const $img = $(el);
    if ($img.attr('data-swap') !== undefined) {
      const $div = $('<div>').attr('data-type', 'drawio');
      $img.replaceWith($div);
      unwrap($, $div);
    } else {
      unwrap($, $img);
    }
  }
  for (const el of $('a').toArray()) {
    const $a = $(el);
    if ($a.attr('data-drop') !== undefined) {
      $a.remove();
      continue;
    }
    if ($a.attr('data-file') !== undefined) {
      const $div = $('<div>').attr('data-type', 'attachment');
      $a.replaceWith($div);
      unwrap($, $div);
    }
  }
  for (const el of $('video').toArray()) unwrap($, $(el));
  return $.html();
}

describe('unwrapFromParagraph (wiki-v2 issue 1032)', () => {
  it('matches upstream on hand-written structures', () => {
    const cases = [
      '<p><img src="a"></p>',
      '<p>  <img src="a">\n</p>',
      '<p>text <img src="a"> more</p>',
      '<p><img src="a"><img src="b"></p>',
      '<p>\n<img src="a">\n<img src="b">\n</p>',
      '<p><span><img src="a"></span></p>',
      '<p><a href="x"><img src="a"></a></p>',
      '<p><a href="x">label <img src="a"></a> after</p>',
      '<a href="x"><p><img src="a"><img src="b"></p></a>',
      '<p><a data-drop href="x">gone</a> <img src="a"></p>',
      '<p><a data-file href="f.pdf">doc</a></p><p>x<a data-file href="g">g</a></p>',
      '<p><img data-swap src="a"> <img src="b"> <!-- c --> </p>',
      '<p> <img src="a"> </p>',
      '<p><video src="v"></video><img src="a">tail</p>',
    ];
    for (const html of cases) {
      expect(processLikeAttachments(html, unwrapNodeFromParagraphs)).toBe(processLikeAttachments(html, upstreamUnwrap));
    }
  });

  it('matches upstream on generated structures (property test, 2,000 cases)', () => {
    let seed = 1032;
    const rand = () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const gen = (depth: number): string => {
      let out = '';
      const n = 1 + Math.floor(rand() * 5);
      for (let i = 0; i < n; i++) {
        const k = rand();
        if (k < 0.25) out += pick([' ', '\n', '  ', 'x', ' y ', ' ', '<!-- c -->']);
        else if (k < 0.45) out += pick(['<img src="i">', '<img data-swap src="i">', '<video src="v"></video>']);
        else if (k < 0.55) out += pick(['<a data-drop href="d">d</a>', '<a data-file href="f">f</a>', '<br>']);
        else if (depth < 4) {
          const tag = pick(['p', 'a', 'span', 'div', 'a']);
          out += `<${tag}${tag === 'a' ? ' href="h"' : ''}>${gen(depth + 1)}</${tag}>`;
        }
      }
      return out;
    };
    for (let i = 0; i < 2000; i++) {
      const html = gen(0);
      expect({ html, out: processLikeAttachments(html, unwrapNodeFromParagraphs) }).toEqual({
        html,
        out: processLikeAttachments(html, upstreamUnwrap),
      });
    }
  });

  it('matches upstream with 1,000 images in one paragraph', () => {
    const html = `<p>${'\n<img src="a">'.repeat(1000)}\n</p><p>${'<img src="b">x'.repeat(500)}</p>`;
    expect(processLikeAttachments(html, unwrapNodeFromParagraphs)).toBe(processLikeAttachments(html, upstreamUnwrap));
  });

  it('is linear: 10,000 images in one paragraph scan each child a constant number of times', () => {
    const n = 10_000;
    const html = `<p>${'\n<img src="a">'.repeat(n)}\n</p>`;
    const $ = load(html);
    const before = unwrapScanStats.childrenScanned;
    const started = performance.now();
    for (const el of $('img').toArray()) unwrapNodeFromParagraphs($, $(el));
    const ms = performance.now() - started;
    const scanned = unwrapScanStats.childrenScanned - before;
    // The paragraph has 2n+1 children: one count, then O(1) per move (upstream: ~n² wrapper objects, ~22 s).
    expect(scanned).toBeLessThanOrEqual(4 * (2 * n + 1));
    expect(ms).toBeLessThan(5000);
    // Every image moved out; the last one left only whitespace behind, so it replaced the paragraph.
    expect($('body > img').length).toBe(n);
    expect($('p').length).toBe(0);
  });
});
