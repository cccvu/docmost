/**
 * CCC #1713: text that holds `:::` reads back as text, not as a callout, and its known limits. Fork-owned; the writer,
 * and why, is editor-ext `ccc/markdown/literal-escape.ts` (`escapeColonRuns`: text, labels, titles, destinations) with
 * `ccc/markdown/url-ends.ts` (bare URLs).
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { type Json, doc, md, para, text } from './markdown-fixtures.testkit';

const read = (markdown: string): Json => htmlToJson(md(markdown)) as Json;
const ATTRS = ['text', 'src', 'alt', 'title', 'href'];
/** The page as one line per node and mark: its type and the attributes above, text included. */
const shape = (node: Json): string[] => {
  const attrs = (n: Json): string =>
    ATTRS.filter((k) => n.attrs?.[k] != null)
      .map((k) => ` ${k}=${JSON.stringify(n.attrs![k])}`)
      .join('');
  const marks = (node.marks ?? []).map((m) => `${m.type}${attrs(m)}`).join(',');
  const self = node.type === 'text' ? `${JSON.stringify(node.text)}[${marks}]` : `${node.type}${attrs(node)}`;
  return [self, ...(node.content ?? []).flatMap((child) => shape(child))];
};

/** `page` is written as `markdown`, and three round trips give `want` (the page unless given) and the same Markdown. */
const roundTrips = (page: Json, markdown: string, want: Json = page): void => {
  let current = page;
  const written: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const out = jsonToMarkdown(current);
    written.push(out);
    current = read(out);
    expect(shape(current)).toEqual(shape(want));
  }
  expect(written[0]).toBe(markdown);
  expect(new Set(written.slice(1)).size).toBe(1);
};

const inline = (src: string): Json => ({ type: 'mathInline', attrs: { text: src } });
const callout = (...content: Json[]): Json => ({ type: 'callout', attrs: { type: 'info' }, content });
const bullet = (...content: Json[]): Json => ({ type: 'bulletList', content: [{ type: 'listItem', content }] });
const heading = (t: string): Json => ({ type: 'heading', attrs: { level: 2 }, content: [text(t)] });
const code = [{ type: 'code' }];
const color = [{ type: 'textStyle', attrs: { color: '#ff0000' } }];
const link = (href: string, title?: string): Json[] => [{ type: 'link', attrs: { href, ...(title && { title }) } }];
const image = (src: string, alt: string): Json => ({ type: 'image', attrs: { src, alt } });
const br: Json = { type: 'hardBreak' };

describe('a third colon in a row is written `\\:` (#1713)', () => {
  it.each<[string, Json, string]>([
    ['paragraphs that read like a callout', doc(para(text(':::info')), para(text('x')), para(text(':::'))), '::\\:info\n\nx\n\n::\\:'],
    [
      'the same paragraphs in a list item',
      doc(bullet(para(text(':::info')), para(text('x')), para(text(':::')))),
      '- ::\\:info\n  \n  x\n  \n  ::\\:',
    ],
    [
      'the same paragraphs in a callout',
      doc(callout(para(text(':::warning')), para(text('y')), para(text(':::')))),
      ':::info\n::\\:warning\n\ny\n\n::\\:\n:::',
    ],
    ['one paragraph', doc(para(text(':::info x'))), '::\\:info x'],
    ['mid-paragraph', doc(para(text('a :::warning b'))), 'a ::\\:warning b'],
    ['a run of four', doc(para(text('a ::::info b')), para(text(':::'))), 'a ::\\:\\:info b\n\n::\\:'],
    ['a heading', doc(heading(':::info x'), para(text(':::'))), '## ::\\:info x\n\n::\\:'],
    ['a formula', doc(para(text('a '), inline(':::info x'), text(' b')), para(text('y')), para(text(':::'))), 'a $::\\:info x$ b\n\ny\n\n::\\:'],
    ['a formula in a callout', doc(callout(para(text('a '), inline('b:::c')))), ':::info\na $b::\\:c$\n:::'],
  ])('%s', (_name, page, markdown) => {
    roundTrips(page, markdown);
  });

  it('two colons stay as they are', () => {
    roundTrips(doc(para(text('a ::info b')), para(text('c::'))), 'a ::info b\n\nc::');
  });
});

describe('a link or image holding `:::` (#1713)', () => {
  it.each<[string, Json, string]>([
    ['a link label', doc(para(text('a :::info b', link('https://x.org/'))), para(text(':::'))), '[a ::\\:info b](https://x.org/)\n\n::\\:'],
    [
      'a link title',
      doc(para(text('t', link('https://x.org/', 'a :::info b'))), para(text(':::'))),
      '[t](https://x.org/ "a ::\\:info b")\n\n::\\:',
    ],
    // A destination gets `&#58;`, so a label equal to its href is never written bare with its `\`.
    ['a link destination in a callout', doc(callout(para(text('t', link('https://x.org/a:::b'))))), ':::info\n[t](https://x.org/a::&#58;b)\n:::'],
    [
      'a link whose label is its href',
      doc(para(text('https://x.org/a:::b', link('https://x.org/a:::b'))), para(text(':::'))),
      '[https://x.org/a::\\:b](https://x.org/a::&#58;b)\n\n::\\:',
    ],
    // The image node keeps no title (markdown-media-escape.spec.ts checks titles on the read-back HTML).
    [
      'an image alt and source',
      doc(para(image('https://x.org/a:::b.png', ':::info x')), para(text(':::'))),
      '![::\\:info x](https://x.org/a::&#58;b.png)\n\n::\\:',
    ],
  ])('%s', (_name, page, markdown) => {
    roundTrips(page, markdown);
  });

  // marked writes a bare URL's text and href as they are, so a backslash there would be kept: it is written as a link.
  it.each<[string, Json, string, Json]>([
    [
      'mid-paragraph',
      doc(para(text('see https://x.org/a:::info b'))),
      'see [https://x.org/a::\\:info](https://x.org/a::&#58;info) b',
      doc(para(text('see '), text('https://x.org/a:::info', link('https://x.org/a:::info')), text(' b'))),
    ],
    [
      'in a callout',
      doc(callout(para(text('see https://x.org/a:::b')))),
      ':::info\nsee [https://x.org/a::\\:b](https://x.org/a::&#58;b)\n:::',
      doc(callout(para(text('see '), text('https://x.org/a:::b', link('https://x.org/a:::b'))))),
    ],
    [
      'ending in `:::` (marked trims it off the URL, so it stays text)',
      doc(para(text('see https://x.org/a::: b'))),
      'see <https://x.org/a>::\\: b',
      doc(para(text('see '), text('https://x.org/a', link('https://x.org/a')), text('::: b'))),
    ],
  ])('a bare URL %s becomes a link', (_name, page, markdown, want) => {
    roundTrips(page, markdown, want);
  });
});

describe('known limitations (#1713)', () => {
  it('inline code is written as it is: a code span holding `:::info x` reads back as text unless a `:::` follows', () => {
    roundTrips(doc(para(text('a '), text(':::info x', code), text(' b'))), 'a `:::info x` b');
  });

  // A backslash is literal in code, so the writer has no escape there; the reader's cut does not skip code spans.
  it('a code span holding `:::info x` before a later `:::` reads back as a callout (a reader limitation)', () => {
    const page = doc(para(text(':::info x', code)), para(text('y')), para(text(':::', code)));
    const out = jsonToMarkdown(page);
    expect(out).toBe('`:::info x`\n\ny\n\n`:::`');
    expect(shape(read(out))).toContain('callout');
  });

  // Each text node is escaped alone, so `::` ending one node and `:` starting the next are written `:::`. Escaping every
  // `:` that starts a node would instead rewrite common text such as `**Note**:` (pinned below). The reader keeps an
  // opener as text only while no unescaped `:::` follows it: a callout's own fence, or another such split, closes it.
  describe('`::` and `:info` in two text nodes (a colour boundary) are written `:::info`', () => {
    const split = (before: string, after: string): Json => para(text(before, color), text(after));
    it.each<[string, Json, string, Json]>([
      ['alone: read back as text', doc(split('a ::', ':info b')), 'a :::info b', doc(para(text('a :::info b')))],
      [
        'before a split `:::`: a callout from the opener to it',
        doc(split('a ::', ':info b'), para(text('y')), split('::', ':')),
        'a :::info b\n\ny\n\n:::',
        doc(para(text('a')), callout(para(text('b')), para(text('y')))),
      ],
      [
        "before a callout: a callout from the opener to that callout's opener, which reads back as text",
        doc(split('a ::', ':info b'), para(text('y')), callout(para(text('z')))),
        'a :::info b\n\ny\n\n:::info\nz\n:::',
        doc(para(text('a')), callout(para(text('b')), para(text('y'))), para(text('info'), br, text('z'), br, text(':::'))),
      ],
    ])('%s', (_name, page, markdown, want) => {
      const out = jsonToMarkdown(page);
      expect(out).toBe(markdown);
      expect(shape(read(out))).toEqual(shape(want));
    });
  });

  // A bare URL over url-ends.ts's `MAX_URL` is left as text and the escape skips it, so its `:::` is written as it is.
  describe('a bare URL over 2048 characters holding `:::`', () => {
    const LONG = `https://e.x/${'a'.repeat(2100)}`;
    const linked = text(LONG, link(LONG));
    const longLinked = text(`${LONG}:::info`, link(`${LONG}:::info`));
    it.each<[string, Json, string, Json]>([
      ['one paragraph: the link runs over `:::info`', doc(para(text(`${LONG}:::info b`))), `${LONG}:::info b`, doc(para(longLinked, text(' b')))],
      [
        'before an escaped closer: no callout, the link runs over `:::info`',
        doc(para(text(`${LONG}:::info`)), para(text('x')), para(text(':::'))),
        `${LONG}:::info\n\nx\n\n::\\:`,
        doc(para(longLinked), para(text('x')), para(text(':::'))),
      ],
      ['after an escaped opener', doc(para(text(':::info')), para(text('x')), para(text(`${LONG}:::`))), `::\\:info\n\nx\n\n${LONG}:::`, doc(para(text(':::info')), para(text('x')), para(linked, text(':::')))],
      [
        "before a callout: a callout from the URL's `:::info` to that callout's opener, which reads back as text",
        doc(para(text(`${LONG}:::info`)), para(text('x')), callout(para(text('z')))),
        `${LONG}:::info\n\nx\n\n:::info\nz\n:::`,
        doc(para(linked), callout(para(text('x'))), para(text('info'), br, text('z'), br, text(':::'))),
      ],
      [
        'opener and closer both in such URLs: a callout, their `:::info` and `:::` lost',
        doc(para(text(`${LONG}:::info`)), para(text('x')), para(text(`${LONG}:::`))),
        `${LONG}:::info\n\nx\n\n${LONG}:::`,
        doc(para(linked), callout(para(text('x')), para(linked))),
      ],
    ])('%s', (_name, page, markdown, want) => {
      const out = jsonToMarkdown(page);
      expect(out).toBe(markdown);
      expect(shape(read(out))).toEqual(shape(want));
    });
  });

  it('a colon after a mark is written as it is', () => {
    roundTrips(doc(para(text('Note', [{ type: 'bold' }]), text(': x'))), '**Note**: x');
  });
});
