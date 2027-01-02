/**
 * Block math (`$$`) and callouts (`:::type`) cut a paragraph in linear time (CCC #1551). Fork-owned.
 *
 * marked reads the rest of the text again after every cut, so each block `start()` stops at the end of its paragraph
 * (a `$$`'s search for its closer reads on, and is remembered) and marked's setext-heading and table tokenizers are
 * bounded (editor-ext `ccc/markdown/block-starts.ts`). Counted by `markdown-linearity.testkit.ts`; its own file, so
 * its large inputs do not add to another spec file's worker heap.
 */
import { markdownToHtml } from '@docmost/editor-ext';
import {
  CALLOUT_CLOSER,
  CODE_SPANS,
  MATH_CLOSER,
  type Meter,
  READ_METERS,
  expectLinear,
  measure,
} from './markdown-linearity.testkit';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as ts from 'typescript';
import {
  PARAGRAPH_FENCE,
  SCAN_REGEXES,
  blockStartCounts,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import { HTML_TAGS } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-rules';

const md = (markdown: string): string => markdownToHtml(markdown) as string;
const BLOCK = (x: string) =>
  `<div data-type="mathBlock" data-katex="true">${x}</div>`;
const CALLOUT = (x: string) =>
  `<div data-type="callout" data-callout-type="info"><p>${x}</p>\n</div>`;
const INLINE = (x: string) =>
  `<span data-type="mathInline" data-katex="true">${x}</span>`;

/** The closer search reads each character at most once per input (`input` is what was converted). */
const expectCloserReadOnce = (read: number, input: string) => {
  expect(read / input.length).toBeLessThanOrEqual(1);
};

/**
 * Converts `input` once and bounds the scans: together they pass over each character at most twice (lheading, then
 * the shared start()), and the `$$` and callout closer searches read each at most once. The scan regexes' own
 * lookahead work is bounded by their shape, pinned below; the long `~` run row counts the one run a quantifier there
 * could split.
 */
const scanned = (input: string): string => {
  const before = blockStartCounts();
  const html = md(input);
  const after = blockStartCounts();
  const perChar =
    (after.scanned + after.setextScanned - before.scanned - before.setextScanned) / input.length;
  expect(perChar).toBeGreaterThan(0);
  expect(perChar).toBeLessThanOrEqual(2);
  expectCloserReadOnce(after.mathCloserRead - before.mathCloserRead, input);
  expectCloserReadOnce(after.calloutCloserRead - before.calloutCloserRead, input);
  return html;
};
const mathBlocks = (html: string) => html.match(/data-type="mathBlock"/g)?.length ?? 0;

describe('block math and callout cuts stay linear', () => {
  // Each row is also held to the meters of the closer searches it makes.
  const CALLOUTS: Meter[] = [CALLOUT_CLOSER, CODE_SPANS];
  it.each<[string, number, Meter[]]>([
    // A block formula mid-paragraph: every cut re-read the rest of its line (table) and paragraph (setext heading).
    ['a $$x$$ ', 24_000, [MATH_CLOSER]],
    // Block formulas at line starts inside one long paragraph.
    ['b\n$$\nx\n$$\n', 20_000, []],
    // A bare `:::` cut the paragraph, and marked merged the rest back in.
    ['a ::: ', 28_000, []],
    // Callouts mid-paragraph.
    ['a :::info x::: ', 20_000, CALLOUTS],
    // Many paragraphs, each with a cut: every `start()` scanned to the end of the text.
    ['p $ :::info x::: $ q\n\n', 24_000, CALLOUTS],
    // Many paragraphs with no cut.
    ['p :: $ q\n\n', 40_000, []],
    // Paragraphs ended by a heading or a fence rather than a blank line.
    ['p\n# h\n', 40_000, []],
    ['p\n```\nc\n```\n', 20_000, []],
    // Paragraphs ended by an HTML block or a thematic break (stock marked is itself quadratic on the second).
    ['line one\nline two\n<!-- note -->\n', 20_000, []],
    ['a\n***\n', 2_000, []],
    // Setext headings back to back: the heading's scan stops at its underline.
    ['p\n===\n', 20_000, []],
    ['Section\n-------\nsome body text line\n', 20_000, []],
    // A `$$` in every paragraph: each one's closer search ends at the next, and the two read as a formula.
    ['costs $$ more\n\n', 20_000, [MATH_CLOSER]],
  ])(
    '%j × %i stays linear',
    (unit, times, meters) => {
      const input = unit.repeat(times);
      // first: the closer searches remember what they found, so a second conversion reads less
      expectLinear(measure(md, input, [...READ_METERS, ...meters]));
      scanned(input);
    },
    60_000,
  );

  // `$` the block-math tokenizer would refuse cuts nothing, so marked merges nothing back with a line break (#1602):
  // one long run of `$`, runs of three, and a `$$` with no closer in every blockquote.
  it.each<[string, number, Meter[]]>([
    ['$', 80_000, []],
    ['a $$$ ', 40_000, []],
    ['> costs $$ more\n\n', 20_000, [MATH_CLOSER]],
  ])(
    '%j × %i makes no math cut, stays linear and adds no line break',
    (unit, times, meters) => {
      const input = unit.repeat(times);
      expectLinear(measure(md, input, [...READ_METERS, ...meters]));
      const cuts = blockStartCounts().mathCuts;
      const html = scanned(input);
      expect(blockStartCounts().mathCuts - cuts).toBe(0);
      expect(html).not.toContain('<br>');
    },
    60_000,
  );

  it('every math cut is one the tokenizer takes: a `$$` per paragraph pairs with the next', () => {
    const input = 'costs $$ more\n\n'.repeat(20_000);
    const cuts = blockStartCounts().mathCuts;
    const html = scanned(input);
    expect(blockStartCounts().mathCuts - cuts).toBe(10_000);
    expect(mathBlocks(html)).toBe(10_000);
  });

  // Passes that stop short of a `$$` reach it again: a list item is read line by line. The closer search reads each
  // character once however often a `$$` is reached, a list item's lines get no cut to scan for, and the setext-heading
  // check reads the item once (markdown-paragraph-ends.spec.ts counts these shapes at two sizes).
  it.each([
    ['a list item, no closer', '- a\n' + '  b\n'.repeat(2_000) + '  $$ ' + '$ '.repeat(20_000), 0],
    ['a list item, closer', '- a\n' + '  b\n'.repeat(2_000) + '  $$ ' + '$ '.repeat(20_000) + '$$', 1],
    ['a nested list item', '- a\n  - b\n' + '    c\n'.repeat(2_000) + '    $$ ' + '$ '.repeat(20_000), 0],
  ])('%s: no math cut, and the scans and closer search read each character a bounded number of times', (_, input, blocks) => {
    const cuts = blockStartCounts().mathCuts;
    expect(mathBlocks(scanned(input))).toBe(blocks);
    expect(blockStartCounts().mathCuts - cuts).toBe(0);
  });

  it.each([
    ['closer', 'y\n|a|\n|-|\n# c\n'.repeat(450) + '$$ z\n' + 'w\n'.repeat(20_000) + '$$', 1],
    ['no closer', 'y\n|a|\n|-|\n# c\n'.repeat(450) + '$$ z\n' + 'w\n'.repeat(20_000), 0],
  ])('paragraphs ended by tables, %s: the scans and closer search read each character a bounded number of times', (_, input, blocks) => {
    expect(mathBlocks(scanned(input))).toBe(blocks);
  });

  // Indented code does not end a setext heading's text: the heading check past the first table reads to the end once,
  // and no later pass in that stretch reads it again.
  it.each([
    ['closer', 'y\n|a|\n|-|\n    c\n'.repeat(450) + '$$ z\n' + 'w\n'.repeat(20_000) + '$$', 1],
    ['no closer', 'y\n|a|\n|-|\n    c\n'.repeat(450) + '$$ z\n' + 'w\n'.repeat(20_000), 0],
  ])('paragraphs ended by tables before indented code, %s: the scans and closer search read each character a bounded number of times', (_, input, blocks) => {
    expect(mathBlocks(scanned(input))).toBe(blocks);
  });

  // One long line: a quantifier that could split a run two ways backtracks with the square of the line's length, as
  // each split the fence line's `~{3,}` could end at is tried again when the line then fails (here at the `$`). The
  // count is of those splits, the regex's own work no counter in the reader sees.
  const fenceSplits = (fence: string, run: number): number => {
    expect(fence).toContain('~{3,}');
    let splits = 0;
    for (let k = 3; k <= run; k++) {
      if (new RegExp(`^(?:${fence.replace('~{3,}', `~{${k}}`)})`).test('~'.repeat(run))) splits++;
    }
    return splits;
  };

  it('a long `~` run before a `$` on one line stays linear: the fence line reads the run one way', () => {
    expectLinear(measure(md, `a\n${'~'.repeat(80_000)}$\n`));
    expect(fenceSplits(PARAGRAPH_FENCE, 64)).toBe(1);
  }, 60_000);

  it('the measurement itself: without `(?!~)` the fence line could end the run anywhere', () => {
    expect(PARAGRAPH_FENCE).toContain('~{3,}(?!~)');
    expect(fenceSplits(PARAGRAPH_FENCE.replace('~{3,}(?!~)', '~{3,}'), 64)).toBe(62);
  });
});

// No counter sees a scan regex's own backtracking, so each one is pinned to a shape reviewed as linear: an edit to
// any of them fails here until its new shape is reviewed and copied in.
describe('the scan regexes are the reviewed linear shapes', () => {
  // Reviewed fragments. Each quantified run ends at a character it cannot take or ends its lookahead, so it never
  // splits two ways: the `~` fence run is matched whole (`(?!~)`), a backtick fence run passes its lookahead only
  // whole, and `.*` stops at a line break; HTML_TAGS is fixed words, pinned to marked above.
  const HTML =
    String.raw` {0,3}(?:<\/?(?:${HTML_TAGS})(?:[ \t]+|\n|\/?>)|<(?:(?:script|pre|style|textarea)(?:[\s>]|$)|!--)` +
    String.raw`|<\?|<![A-Za-z]|<!\[CDATA\[)`;
  const LIST = String.raw` {0,3}(?:[*+-]|0{0,8}1[.)])[ \t]+[^ \t\n]`;
  const BREAK = String.raw` {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})`;
  const FENCE = String.raw` {0,3}(?:\x60{3,}(?=[^\x60\n]*(?:\n|$))|~{3,}(?!~))[^\n$:]*(?:\n|$)`;
  const FENCE_START = String.raw` {0,3}(?:${'`'}{3,}(?=[^${'`'}\n]*(?:\n|$))|~{3,})`;
  const HEADING = String.raw` {0,3}#{1,6}(?:[ \t\n]|$)`;
  const BLANK = String.raw`[ \t]*\n`;
  const ATX_OR_QUOTE = String.raw` {0,3}(?:#{1,6}(?:[ \t\n]|$)|>)`;
  const P_END = [BLANK, String.raw`${BREAK}(?:\n|$)`, ATX_OR_QUOTE, LIST, FENCE, HTML].join('|');
  const TABLE =
    String.raw` *[^\n ].*\n {0,3}(?!-[ \t])(?:\|[ \t]*)?:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?(?:\n|$)`;
  const TEXT_ENDS = [BLANK, LIST, FENCE_START, ' {0,3}>', HEADING, String.raw`${BREAK}(?:\n+|$)`, HTML].join('|');
  const UNDERLINE = String.raw` {0,3}(?:=+|-+)[ \t]*(?:\n|$)`;
  const CANDIDATE = String.raw`\$\$+|:::(?=([a-zA-Z0-9]+)\s)`;
  const REVIEWED: Record<string, string> = {
    // a `$` run, a `:::` whose lookahead reads only the type after it, or a line break whose lookahead reads two lines
    SCAN: String.raw`${CANDIDATE}|\n(?=(?:${P_END})(?<p>)|${TABLE}(?<t>))`,
    // SCAN without the table: a line break's lookahead reads one line
    SCAN_NO_TABLE: String.raw`${CANDIDATE}|\n(?=(?:${P_END})(?<p>))`,
    // SCAN with more one-line alternatives at a line break, and single characters
    SETEXT_SCAN:
      String.raw`${CANDIDATE}|\n(?=${UNDERLINE}(?<u>)|(?:${TEXT_ENDS})(?<x>)|(?:${P_END})(?<p>)|${TABLE}(?<t>))` +
      String.raw`|[\r\u2028\u2029](?<end>)`,
    // a line break whose lookahead reads one line, or single characters
    SETEXT_TAIL: String.raw`\n(?=${UNDERLINE}(?<u>)|${TEXT_ENDS})|[\r\u2028\u2029]`,
  };

  it('every scan regex matches its reviewed shape and flags exactly', () => {
    const actual = Object.entries(SCAN_REGEXES).map(([name, re]) => [name, String(re)]);
    const reviewed = Object.entries(REVIEWED).map(([name, source]) => [name, String(new RegExp(source, 'g'))]);
    expect(actual).toEqual(reviewed);
  });

  // The list is complete: block-starts.ts builds no regex but these, and holds no regex literal. Only its own source is
  // read: a regex built in a module it imports is outside this check.
  const SOURCE = readFileSync(
    join(dirname(require.resolve('@docmost/editor-ext/package.json')), 'src/lib/ccc/markdown/block-starts.ts'),
    'utf8',
  );
  /** The `RegExp(...)` and `new RegExp(...)` calls and the regex literals in `source`. */
  const regexesIn = (source: string): { built: number; literals: number } => {
    const file = ts.createSourceFile('block-starts.ts', source, ts.ScriptTarget.Latest, true);
    let built = 0;
    let literals = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isRegularExpressionLiteral(node)) literals++;
      const call = ts.isNewExpression(node) || ts.isCallExpression(node);
      if (call && node.expression.getText(file) === 'RegExp') built++;
      ts.forEachChild(node, visit);
    };
    visit(file);
    return { built, literals };
  };

  it('block-starts.ts makes no other regex', () => {
    expect(regexesIn(SOURCE)).toEqual({ built: Object.keys(REVIEWED).length, literals: 0 });
  });

  it('control: the check reports one more regex built or written', () => {
    const built = Object.keys(REVIEWED).length;
    expect(regexesIn(`${SOURCE}\nconst extra = new RegExp('a');`)).toEqual({ built: built + 1, literals: 0 });
    expect(regexesIn(`${SOURCE}\nconst extra = RegExp('a');`)).toEqual({ built: built + 1, literals: 0 });
    expect(regexesIn(`${SOURCE}\nconst extra = /a/;`)).toEqual({ built, literals: 1 });
  });
});

// marked strips a paragraph's leading whitespace (markedjs/marked#4348), so the text after a cut reads without it.
describe('where a block cut lands (CCC #1551)', () => {
  it('a block formula in a list item under a paragraph is not a setext underline', () => {
    expect(md('Item\n- $$x$$')).toBe(
      `<p>Item</p>\n<ul>\n<li>${BLOCK('x')}</li>\n</ul>\n`,
    );
  });

  it('a bare `:::` neither cuts the paragraph nor adds a line break', () => {
    expect(md('a ::: b')).toBe('<p>a ::: b</p>\n');
    expect(md('Title ::: x\n===')).toBe('<h1>Title ::: x</h1>\n');
  });

  it('a callout mid-paragraph still cuts it', () => {
    expect(md('p :::info x::: q')).toBe(
      `<p>p </p>\n${CALLOUT('x')}<p>q</p>\n`,
    );
  });

  it('an escaped `$$` after a cut opens nothing', () => {
    expect(md(String.raw`a $$x$$ b \$$ c`)).toBe(
      `<p>a </p>\n${BLOCK('x')}<p>b $$ c</p>\n`,
    );
  });

  it.each([
    ['Title\n===', '<h1>Title</h1>\n'],
    ['Title\nmore\n---', '<h2>Title<br>more</h2>\n'],
    ['p $$x$$ q\n\nr\n===', `<p>p </p>\n${BLOCK('x')}<p>q</p>\n<h1>r</h1>\n`],
  ])(
    'a setext heading with no block opener reads as before: %j',
    (markdown, html) => {
      expect(md(markdown)).toBe(html);
    },
  );

  it('a setext heading whose text holds a block opener is cut like a paragraph', () => {
    expect(md('Title $$x$$\n===')).toBe(
      `<p>Title </p>\n${BLOCK('x')}<p>===</p>\n`,
    );
    expect(md('Title :::info x::: y\n===')).toBe(
      `<p>Title </p>\n${CALLOUT('x')}<h1>y</h1>\n`,
    );
  });

  it('a table on the line after a block formula still reads', () => {
    expect(md('a $$x$$\n| b | c |\n|---|---|\n| d | e |')).toBe(
      `<p>a </p>\n${BLOCK('x')}<table>\n<thead>\n<tr>\n<th>b</th>\n<th>c</th>\n</tr>\n</thead>\n` +
        '<tbody><tr>\n<td>d</td>\n<td>e</td>\n</tr>\n</tbody></table>\n',
    );
  });

  it.each([
    ['tight', '- [ ] a $$x$$ b\n- [x] :::info y::: z'],
    ['loose', '- [ ] a $$x$$ b\n\n- [x] :::info y::: z'],
  ])(
    'a %s task item holding a `$$` or a callout opener reads as before (a list item is not cut)',
    (_, markdown) => {
      const html = md(markdown);
      expect(html.match(/data-type="taskItem"/g)).toHaveLength(2);
      expect(html).toContain(
        `<input disabled="" type="checkbox"> a ${INLINE('x')} b`,
      );
      expect(html).toContain(
        '<input checked="" disabled="" type="checkbox"> :::info y::: z',
      );
      expect(html).not.toContain('data-type="mathBlock"');
      expect(html).not.toContain('data-type="callout"');
    },
  );

  it('a mid-line `$$` in a nested list leaves no state behind: the table after it reads', () => {
    const html = md('- a\n  - b $$x$$ c\n\n| d | e |\n|---|---|\n| f | g |');
    expect(html).toContain(
      '</ul>\n<table>\n<thead>\n<tr>\n<th>d</th>\n<th>e</th>',
    );
    expect(html).toContain('<td>f</td>\n<td>g</td>');
  });

  it("a table at the start of a blockquote's lazy chunk still reads (it starts a line)", () => {
    expect(md('> a\nc | d\n> |---|---|')).toBe(
      '<blockquote>\n<p>a</p>\n<table>\n<thead>\n<tr>\n<th>c</th>\n<th>d</th>\n</tr>\n</thead>\n</table>\n</blockquote>\n',
    );
  });

  // The scan stops at an HTML block only where marked's own paragraph does: a marked bump that changes the list fails here.
  it("the HTML block tags that end a paragraph are the installed marked's own", () => {
    const { Lexer } = createRequire(require.resolve('@docmost/editor-ext'))('marked');
    const tags = /<\\\/\?\(\?:([^)]+)\)/.exec(Lexer.rules.block.normal.paragraph.source)?.[1];
    expect(tags).toBe(HTML_TAGS);
  });

  it('no table starts right after a block formula on the same line', () => {
    expect(md('p\nq $$x$$ b | c\n|---|---|')).toBe(
      `<p>p<br>q </p>\n${BLOCK('x')}<p>b | c<br>|---|---|</p>\n`,
    );
  });

  it('an unclosed callout opener cuts nothing (CCC #1712)', () => {
    expect(md('a :::info b')).toBe('<p>a :::info b</p>\n');
    expect(md('> a :::info b\n\n'.repeat(2))).toBe(
      '<blockquote>\n<p>a :::info b</p>\n</blockquote>\n'.repeat(2),
    );
    // With no cut, a table interrupts the paragraph as in stock marked.
    expect(md('p\nq :::info b | c\n|---|---|')).toBe(
      '<p>p</p>\n<table>\n<thead>\n<tr>\n<th>q :::info b</th>\n<th>c</th>\n</tr>\n</thead>\n</table>\n',
    );
  });

  // A blockquote lexes each lazy chunk as a new text with the same token array, so a chunk's "no closer" must not carry
  // over: here the second chunk's `$$ $$` is a formula although the first chunk's `$$x-` has no closer.
  it("a blockquote's lazy chunk is searched for its own closer", () => {
    expect(md('>  $$x- \n$$$ $$ $$')).toBe(
      `<blockquote>\n<p>$$x-<br>$$$ </p>\n${BLOCK('')}</blockquote>\n`,
    );
  });

  it('a `$$` with no closer cuts nothing (CCC #1602)', () => {
    expect(md('costs $$ more')).toBe('<p>costs $$ more</p>\n');
    expect(md('> a $$ b\n\n'.repeat(2))).toBe(
      '<blockquote>\n<p>a $$ b</p>\n</blockquote>\n'.repeat(2),
    );
    // With no cut, a table interrupts the paragraph as in stock marked.
    expect(md('p\nq $$ b | c\n|---|---|')).toBe(
      '<p>p</p>\n<table>\n<thead>\n<tr>\n<th>q $$ b</th>\n<th>c</th>\n</tr>\n</thead>\n</table>\n',
    );
  });
});

describe('a run of three or more `$` cuts nothing (CCC #1602)', () => {
  it.each([
    ['a $$$ b', '<p>a $$$ b</p>\n'],
    ['a $$$$ b', '<p>a $$$$ b</p>\n'],
    ['$$$ b', '<p>$$$ b</p>\n'],
    ['a $$$', '<p>a $$$</p>\n'],
    ['Title $$$ x\n===', '<h1>Title $$$ x</h1>\n'],
    // Unescaped, it opens no block formula, and its closing `$$` has no closer of its own.
    ['$$$x$$', '<p>$$$x$$</p>\n'],
    ['a $$$x$$ b', '<p>a $$$x$$ b</p>\n'],
  ])('%j', (markdown, html) => {
    expect(md(markdown)).toBe(html);
  });

  it('an escaped first `$` is text and the `$$` after it still opens a formula', () => {
    expect(md(String.raw`\$$$x$$ y`)).toBe(
      `<p>$</p>\n${BLOCK('x')}<p>y</p>\n`,
    );
  });

  it('a callout after a run still cuts the paragraph', () => {
    expect(md('$$$ :::info x::: y')).toBe(
      `<p>$$$ </p>\n${CALLOUT('x')}<p>y</p>\n`,
    );
  });
});
