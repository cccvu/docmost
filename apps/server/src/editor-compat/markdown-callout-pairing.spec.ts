/**
 * CCC #1750 — which `:::` closes a callout: the first outside a code span two or more characters past the type, on a
 * line that is not code (#1781), unless that one is shaped like an opener (whitespace, `:::`, a type, a whitespace):
 * then the callout has no closer, so no opener pairs with the next one. Fork-owned; it loads only the built editor-ext
 * (`ccc/markdown/callout-close.ts`, `ccc/markdown/code-fences.ts`).
 * Counted, never timed.
 */
import {
  calloutClose,
  calloutCloserReadChars,
  closeAfter,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/callout-close';
import { blockStartCounts } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { noteLexedText } from '@docmost/editor-ext/dist/lib/ccc/markdown/code-spans';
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

/**
 * Converts `input` once: the callout cuts, and the characters the callout closer search read (`read`) and read per
 * input character (`reads`).
 */
function counted(input: string): { html: string; cuts: number; read: number; reads: number } {
  const before = blockStartCounts();
  const html = md(input);
  const after = blockStartCounts();
  const read = after.calloutCloserRead - before.calloutCloserRead;
  return { html, cuts: after.calloutCuts - before.calloutCuts, read, reads: read / input.length };
}

describe('a callout closes at the first `:::` past its type; an opener-shaped one leaves it unclosed (#1750)', () => {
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
    // the second opener's search resumes where the first stopped and finds its closer inside the colon run
    [
      'an opener, then a callout closed inside the colon run after its type, over an underline',
      'a :::info b :::warning :::: c\n===',
      `<p>a :::info b </p>\n${CALLOUT('warning', '<p>:</p>\n')}<h1>c</h1>\n`,
      1,
    ],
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
    // a type is letters of either case and digits
    ['an opener with a capital letter later on the line', ':::info x :::Warning y :::', 10, -1],
    ['an opener with a digit later on the line', ':::info x :::2 y :::', 10, -1],
    ['agree: a `:::` before a character no type holds', ':::info x :::- y :::', 10, 10],
    ['an empty callout before a callout (upstream closes at the next opener)', ':::info\n\n:::\n\n:::warning\nx\n:::', 14, 9],
    ['an empty callout before code holding `:::` (upstream closes in the code)', ':::info\n\n:::\n\n```\n:::\n```', 18, 9],
    ['a closer right after two whitespace characters (upstream takes one more `:`)', ':::info  ::::', 10, 9],
    // a fenced code block is skipped (#1781), so its opener-shaped line is code and the callout closes after it
    // (upstream closes inside the fence)
    ['a callout holding a fenced `:::warning` line', ':::info\n```\n:::warning x\n```\n:::', 12, 29],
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

  // the fence is skipped (#1781): see the fenced row above
  it('a callout holding a fenced `:::warning` line: the callout and the code read back', () => {
    const page = read(jsonToMarkdown(htmlToJson(CALLOUT('info', '<pre><code>:::warning x</code></pre>'))));
    expect(calloutTypes(page)).toEqual(['info']);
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
    // the setext and `start()` scans of a blockquote's text share the closer memo (spanKey)
    ['an unclosed opener in a blockquote before a long paragraph', `> q :::info b ${'c '.repeat(N)}`, 0],
    // the `start()` scan's search walks each colon run once, not once per `:::` in it
    ['a colon run before an opener after every callout', ':::info ``:::info :::::::::::info \n'.repeat(N), N],
    // each callout closes inside the colon run after it
    ['a colon run after every opener', ':::info ::::::::x '.repeat(N), N],
  ])('%s', (_name, input, count) => {
    const { html, reads } = counted(input);
    expect(callouts(html)).toBe(count);
    expect(reads).toBeGreaterThan(0.5); // the search read the input (anti-vacuity)
    expect(reads).toBeLessThanOrEqual(1);
  });

  // A search reads from two characters past its callout's type through its closer, never the text before: the memo
  // resumes only from an end inside the text asked about.
  it.each<[string, string, number, number]>([
    ['callouts back to back', ':::info a\n:::\n:::warning x\n:::', 2, 8],
    ['a callout after a cut callout and a paragraph', 'p :::info x::: q\n\n:::warning y\n:::\n', 2, 7],
    ['a callout after code holding `:::`', ':::info\nA\n:::\n\n```\n:::\n```\n\n:::warning\nB\n:::\n', 2, 8],
    ['callouts back to back, over and over', ':::info a\n:::\n:::warning x\n:::\n'.repeat(N), 2 * N, 8 * N],
    ['a callout closed by a glued `:::` mid-paragraph, over and over', 'a :::info x::: '.repeat(N), N, 3 * N],
  ])('%s: each search reads only its own callout', (_name, input, count, read) => {
    const got = counted(input);
    expect([callouts(got.html), got.read]).toEqual([count, read]);
  });
});

describe('a warm closer memo answers as a fresh search does (#1750)', () => {
  const PIECES = [':', '::', ':::', '::::::', ':::info ', ':::a\n', ':::Ab1 ', ':::x:::', ' ', '\t', '\n', '`', '``', 'b', '> '];
  /** A seeded generator of numbers in [0, 1). */
  const random = (seed: number) => () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  function* wholes(seed: number, count: number): Generator<string> {
    const next = random(seed);
    for (let k = 0; k < count; k++) {
      let text = '';
      const len = 1 + Math.floor(next() * 16);
      for (let j = 0; j < len; j++) text += PIECES[Math.floor(next() * PIECES.length)];
      yield text;
    }
  }

  // Per lexed string, one key asked at random suffixes and type ends, so the memo is asked behind, inside and past what
  // it read; each answer against a fresh key's search of the same query.
  it('many queries on one lexed string, in any order, answer as a fresh key does', () => {
    const rows: unknown[] = [];
    let closed = 0;
    const warm = { hits: 0, resumes: 0 };
    const next = random(99);
    for (const whole of wholes(17, 3000)) {
      const key = {};
      noteLexedText(key, whole);
      for (let q = 0; q < 30; q++) {
        const start = Math.floor(next() * (whole.length + 1));
        const src = whole.slice(start);
        const typeEnd = Math.floor(next() * (src.length + 1));
        let before = calloutCloserReadChars();
        const got = closeAfter(src, typeEnd, key);
        const warmRead = calloutCloserReadChars() - before;
        const fresh = {};
        noteLexedText(fresh, whole);
        before = calloutCloserReadChars();
        const want = closeAfter(src, typeEnd, fresh);
        const freshRead = calloutCloserReadChars() - before;
        if (got !== want && rows.length < 5) rows.push({ whole, start, typeEnd, got, want });
        if (want !== -1) closed++;
        // answered from the memo with no search, or by a search resumed from its end
        if (warmRead < freshRead) warm[warmRead === 0 ? 'hits' : 'resumes']++;
      }
    }
    expect(rows).toEqual([]);
    expect(closed).toBeGreaterThan(10_000); // the queries reach closers (anti-vacuity)
    expect(warm.hits).toBeGreaterThan(10_000); // the memo answers (anti-vacuity)
    expect(warm.resumes).toBeGreaterThan(500);
  });
});
