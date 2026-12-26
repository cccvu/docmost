/**
 * A link label's Markdown export: label text keeps a literal `~` and `==` over a Markdown round trip, and a link written
 * bare stays unescaped. Fork-owned; the rule is `linkRule` (editor-ext `ccc/markdown/literal-escape.ts`).
 *
 * Its own file, like each markdown-fidelity-*.spec.ts area, so no single file holds a jest worker near its heap limit.
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { htmlToMarkdown, markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string; marks?: Json[] };

const text = (t: string, marks?: Json[]): Json => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
const para = (...content: Json[]): Json => ({ type: 'paragraph', content });
const doc = (...content: Json[]): Json => ({ type: 'doc', content });
const md = (markdown: string): string => markdownToHtml(markdown) as string;

/** Every node of a type in a ProseMirror JSON tree. */
function findAll(node: Json, type: string, out: Json[] = []): Json[] {
  if (node.type === type) out.push(node);
  for (const child of node.content ?? []) findAll(child, type, out);
  return out;
}
const marksOf = (node: Json): string[] => findAll(node, 'text').flatMap((t) => (t.marks ?? []).map((m) => m.type));

// marked never autolinks inside a link label, so label text gets the full escape even where it is shaped like a URL. A
// link written bare (an http(s) URL as its own text) is written as its href, never its label, and stays unescaped.
describe('a link label keeps its ~ and == literal over a Markdown round trip (#1414)', () => {
  const link = (href: string): Json => ({ type: 'link', attrs: { href } });
  const roundTrip = (page: Json): Json => htmlToJson(md(jsonToMarkdown(page))) as Json;
  const plain = (page: Json): string => findAll(page, 'text').map((t) => t.text).join('');

  it.each<[string, Json, string]>([
    ['a URL-shaped label with ~x~', doc(para(text('https://x.org/~a~b', [link('https://y.org')]))), '[https://x.org/\\~a\\~b](https://y.org)'],
    ['a URL-shaped label with ==x==', doc(para(text('https://x.org/==y==', [link('https://y.org')]))), '[https://x.org/\\==y==](https://y.org)'],
    ['a label of text around a URL', doc(para(text('see https://x.org/~a~ now', [link('https://y.org')]))), '[see https://x.org/\\~a\\~ now](https://y.org)'],
    [
      'a URL-shaped label in bold',
      doc(para(text('https://x.org/~a~b', [link('https://y.org'), { type: 'bold' }]))),
      '[**https://x.org/\\~a\\~b**](https://y.org)',
    ],
    ['a mailto: label equal to its href', doc(para(text('mailto:a~b~@x.org', [link('mailto:a~b~@x.org')]))), '[mailto:a\\~b\\~@x.org](mailto:a~b~@x.org)'],
  ])('%s is escaped and reads back with no strike or highlight, over two round trips', (_name, page, markdown) => {
    expect(jsonToMarkdown(page)).toBe(markdown);
    let current = page;
    for (let pass = 0; pass < 2; pass++) {
      current = roundTrip(current);
      expect(plain(current)).toBe(plain(page));
      expect(marksOf(current)).toEqual(marksOf(page));
    }
  });

  it('Markdown with an escaped URL-shaped label is stable over two read-then-write passes', () => {
    const markdown = '[https://x.org/\\~a\\~b and \\==c==](https://y.org) then https://z.org/~d~e end';
    let current = markdown;
    for (let pass = 0; pass < 2; pass++) {
      current = jsonToMarkdown(htmlToJson(md(current)) as Json);
      expect(current).toBe(markdown);
    }
  });

  it.each<[string, string, string]>([
    ['a link inside bold', '<p><strong><a href="https://y.org">https://x.org/~a~b</a></strong></p>', '**[https://x.org/\\~a\\~b](https://y.org)**'],
    ['a code span inside the label stays verbatim', '<p><a href="https://y.org"><code>https://x.org/~a~</code></a></p>', '[`https://x.org/~a~`](https://y.org)'],
    ['a www. label equal to its href', '<p><a href="www.x.org/~a~">www.x.org/~a~</a></p>', '[www.x.org/\\~a\\~](www.x.org/~a~)'],
    ['a bare URL after a link stays unescaped', '<p><a href="https://y.org">t</a> https://x.org/~a~ end</p>', '[t](https://y.org) https://x.org/~a~ end'],
    ['a link written bare stays unescaped', '<p><a href="https://x.org/~a~b">https://x.org/~a~b</a> end</p>', 'https://x.org/~a~b end'],
    ['a link written bare and glued to text keeps its <url> form', '<p><a href="https://x.org/~a~">https://x.org/~a~</a>b</p>', '<https://x.org/~a~>b'],
    [
      'a label equal to its href with an element inside is escaped',
      '<p><a href="https://x.org/~a~b">https://x.org/~a~<em>b</em></a> end</p>',
      '[https://x.org/\\~a\\~*b*](https://x.org/~a~b) end',
    ],
    [
      'a label equal to its href, all in bold, is escaped',
      '<p><a href="https://x.org/~a~"><strong>https://x.org/~a~</strong></a></p>',
      '[**https://x.org/\\~a\\~**](https://x.org/~a~)',
    ],
    [
      'a label equal to its href inside a span is escaped, so it is bracketed',
      '<p><a href="https://x.org/~a~"><span>https://x.org/~a~</span></a> end</p>',
      '[https://x.org/\\~a\\~](https://x.org/~a~) end',
    ],
    [
      'a label equal to its href inside a span with nothing to escape stays bare',
      '<p><a href="https://x.org/a"><span>https://x.org/a</span></a> end</p>',
      'https://x.org/a end',
    ],
    ['the text of a javascript: link (dropped) keeps its bare URL', '<p><a href="javascript:x">https://x.org/~a~</a> b</p>', 'https://x.org/~a~ b'],
    [
      'a javascript: link, then a URL-shaped label',
      '<p><a href="javascript:x">j</a> <a href="https://y.org">https://x.org/~a~b</a></p>',
      'j [https://x.org/\\~a\\~b](https://y.org)',
    ],
    [
      'a name anchor, then a URL-shaped label',
      '<p><a name="n">n</a> <a href="https://y.org">https://x.org/~a~b</a></p>',
      'n [https://x.org/\\~a\\~b](https://y.org)',
    ],
    [
      'two javascript: links, then a URL-shaped label',
      '<p><a href="javascript:x">j</a><a href=" JavaScript:y">k</a> <a href="https://y.org">https://x.org/~a~b</a></p>',
      'jk [https://x.org/\\~a\\~b](https://y.org)',
    ],
    [
      'a URL-shaped label, then a bare URL',
      '<p><a href="https://y.org">https://x.org/~a~</a> https://z.org/~b~ end</p>',
      '[https://x.org/\\~a\\~](https://y.org) https://z.org/~b~ end',
    ],
  ])('%s', (_name, html, expected) => {
    const markdown = htmlToMarkdown(html);
    expect(markdown).toBe(expected);
    expect(md(markdown)).not.toMatch(/<(del|s|mark)>/);
  });
});
