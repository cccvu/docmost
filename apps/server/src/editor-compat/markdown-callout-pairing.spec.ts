/**
 * CCC #1750 — which `:::` closes a callout: the first outside a code span two or more characters past the type, unless
 * it is shaped like an opener (whitespace, `:::`, a type, a whitespace), which closes nothing, so no opener pairs with
 * the next one. Fork-owned; it loads only the built editor-ext (`ccc/markdown/callout-close.ts`). Counted, never timed.
 */
import { calloutClose } from '@docmost/editor-ext/dist/lib/ccc/markdown/callout-close';
import { blockStartCounts } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { type Json, findAll, md } from './markdown-fixtures.testkit';
import { expectRoundTrip, read } from './markdown-round-trip.testkit';

/** Upstream's callout tokenizer rule. */
const UPSTREAM = /^:::([a-zA-Z0-9]+)\s+([\s\S]+?):::/;
const OPENER = /:::(?=([a-zA-Z0-9]+)\s)/;
const CALLOUT = (type: string, x: string) => `<div data-type="callout" data-callout-type="${type}">${x}</div>`;
const callouts = (html: string): number => html.match(/data-type="callout"/g)?.length ?? 0;
const calloutTypes = (page: Json): unknown[] => findAll(page, 'callout').map((c) => c.attrs?.type);
const codeTexts = (page: Json): unknown[] => findAll(page, 'codeBlock').flatMap((c) => findAll(c, 'text').map((t) => t.text));

/** For the first opener in `s`: the index of its closing `:::` by upstream's rule and by the fork's (-1: none). */
function closers(s: string): [number, number] {
  const at = s.search(OPENER);
  const src = s.slice(at);
  const old = UPSTREAM.exec(src);
  const close = calloutClose({}, src, 3 + OPENER.exec(src)![1].length);
  return [old === null ? -1 : at + old[0].length - 3, close === -1 ? -1 : at + close];
}

/** Converts `input` once: the callout cuts, and the characters the callout closer search read per input character. */
function counted(input: string): { html: string; cuts: number; reads: number } {
  const before = blockStartCounts();
  const html = md(input);
  const after = blockStartCounts();
  return {
    html,
    cuts: after.calloutCuts - before.calloutCuts,
    reads: (after.calloutCloserRead - before.calloutCloserRead) / input.length,
  };
}

describe('a callout closes at the first `:::` not shaped like an opener (#1750)', () => {
  it.each<[string, string, string, number]>([
    ['two openers on two lines: both text', 'a :::info b\na :::info b', '<p>a :::info b<br>a :::info b</p>\n', 0],
    [
      'an opener before a callout on the line: text, and the callout',
      ':::info x :::warning y :::',
      `<p>:::info x </p>\n${CALLOUT('warning', '<p>y</p>\n')}`,
      1,
    ],
    ['a closer glued to the body: it closes', ':::info body:::tail text', `${CALLOUT('info', '<p>body</p>\n')}<p>tail text</p>\n`, 0],
    [
      'an opener glued to text: it closes, as upstream reads',
      ':::info x\na:::info b',
      `${CALLOUT('info', '<p>x<br>a</p>\n')}<p>info b</p>\n`,
      0,
    ],
    [
      'an empty callout, then a callout',
      ':::info\n\n:::\n\n:::warning\nx\n:::',
      `${CALLOUT('info', '')}${CALLOUT('warning', '<p>x</p>\n')}`,
      0,
    ],
    ['a closer right after two whitespace characters', ':::info  ::::', `${CALLOUT('info', '')}<p>:</p>\n`, 0],
  ])('%s', (_name, markdown, html, cuts) => {
    const got = counted(markdown);
    expect([got.html, got.cuts]).toEqual([html, cuts]);
    expect(got.reads).toBeGreaterThan(0); // the closer search ran (anti-vacuity)
    expect(got.reads).toBeLessThanOrEqual(1);
  });

  // [markdown, upstream's closer, the fork's]: where the rules part, and where they agree.
  it.each<[string, string, number, number]>([
    ['agree: a closer glued to the body', ':::info body:::tail text', 12, 12],
    ['agree: an opener glued to text', ':::info x\na:::info b', 11, 11],
    ['agree: a closer on its own line', ':::info\nx\n:::', 10, 10],
    ['an opener on the next line (upstream pairs the two)', 'a :::info b\na :::info b', 14, -1],
    ['an opener later on the line', ':::info x :::warning y :::', 10, -1],
    ['an empty callout before a callout (upstream closes at the next opener)', ':::info\n\n:::\n\n:::warning\nx\n:::', 14, 9],
    ['an empty callout before code holding `:::` (upstream closes in the code)', ':::info\n\n:::\n\n```\n:::\n```', 18, 9],
    ['a closer right after two whitespace characters (upstream takes one more `:`)', ':::info  ::::', 10, 9],
    // known limitation: a fenced code block is not skipped, so its opener-shaped line closes nothing: the callout's
    // wrapper is lost, its content kept (upstream closes inside the fence, losing both).
    ['a callout holding a fenced `:::warning` line', ':::info\n```\n:::warning x\n```\n:::', 12, -1],
    ['a long URL ending in `:::info`, then a callout', `https://e.x/${'a'.repeat(30)}:::info\n\nx\n\n:::info\nz\n:::`, 54, -1],
  ])('%s', (_name, markdown, upstream, fork) => {
    expect(closers(markdown)).toEqual([upstream, fork]);
  });

  it('control: upstream rule pairs two openers on two lines into a callout, losing both `:::`', () => {
    const issue = 'a :::info b\na :::info b';
    const old = UPSTREAM.exec(issue.slice(2));
    expect(old?.[0]).toBe(':::info b\na :::');
    expect(old?.[2].trim()).toBe('b\na');
    expect(callouts(md(issue))).toBe(0);
  });
});

describe('export round trip (#1750)', () => {
  /** Three round trips from `html` read back these callout types each time. */
  const expectCallouts = (html: string, types: string[]): void => {
    let page = htmlToJson(html) as Json;
    for (let pass = 0; pass < 3; pass++) {
      page = read(jsonToMarkdown(page));
      expect(calloutTypes(page)).toEqual(types);
    }
  };

  it('an empty callout before a callout: both read back', () => {
    const html = `${CALLOUT('info', '<p></p>')}${CALLOUT('warning', '<p>x</p>')}`;
    expectRoundTrip(html, ':::info\n\n:::\n\n:::warning\nx\n:::');
    expectCallouts(html, ['info', 'warning']);
  });

  it('an empty callout before code holding `:::`: both read back', () => {
    const html = `${CALLOUT('info', '<p></p>')}<pre><code>:::</code></pre>`;
    const markdown = jsonToMarkdown(htmlToJson(html) as Json);
    expect(markdown).toBe(':::info\n\n:::\n\n```\n:::\n```');
    expectCallouts(html, ['info']);
    expect(codeTexts(read(markdown))).toEqual([':::\n']);
  });

  // `::` and `:info` in two text nodes are written `:::info` (markdown-callout-text.spec.ts): text again, each time.
  it('two openers split by a colour boundary: text, then written escaped', () => {
    const split = '<p><span style="color: #ff0000">a ::</span>:info b</p>';
    expectRoundTrip(split + split, 'a :::info b\n\na :::info b', {
      expected: '<p>a :::info b</p><p>a :::info b</p>',
      later: 'a ::\\:info b\n\na ::\\:info b',
    });
    expectCallouts(split + split, []);
  });

  it('a split opener between two callouts: text, and both callouts', () => {
    const html = `${CALLOUT('info', '<p>z</p>')}<p><span style="color: #ff0000">a ::</span>:info b</p>${CALLOUT('danger', '<p>w</p>')}`;
    expectRoundTrip(html, ':::info\nz\n:::\n\na :::info b\n\n:::danger\nw\n:::', {
      expected: `${CALLOUT('info', '<p>z</p>')}<p>a :::info b</p>${CALLOUT('danger', '<p>w</p>')}`,
      later: ':::info\nz\n:::\n\na ::\\:info b\n\n:::danger\nw\n:::',
    });
    expectCallouts(html, ['info', 'danger']);
  });

  // known limitation: see the fenced row above; the code is kept.
  it('a callout holding a fenced `:::warning` line: the code reads back, the callout does not', () => {
    const page = read(jsonToMarkdown(htmlToJson(CALLOUT('info', '<pre><code>:::warning x</code></pre>'))));
    expect(calloutTypes(page)).toEqual([]);
    expect(codeTexts(page)).toEqual([':::warning x\n']);
  });
});

describe('the closer search reads each character at most once, counted (#1750)', () => {
  const N = 20_000;

  it.each<[string, string, number]>([
    ['an opener-shaped `:::` after every opener', ':::a '.repeat(N), 0],
    ['an opener-shaped `:::` with a long type', `a :::info x :::${'a'.repeat(N)} b`, 0],
    ['an empty callout closed by a `:::` with a long run after it', `:::info\n\n:::${'a'.repeat(N)}`, 1],
    ['an opener on every line', 'a :::info b\n'.repeat(N), 0],
    ['a callout closed by a glued `:::` mid-paragraph, over and over', 'a :::info x::: '.repeat(N), N],
    // the setext and `start()` scans of a blockquote's text share the closer memo (spanKey)
    ['an unclosed opener in a blockquote before a long paragraph', `> q :::info b ${'c '.repeat(N)}`, 0],
  ])('%s', (_name, input, count) => {
    const { html, reads } = counted(input);
    expect(callouts(html)).toBe(count);
    expect(reads).toBeGreaterThan(0.5); // the search read the input (anti-vacuity)
    expect(reads).toBeLessThanOrEqual(1);
  });
});
