/**
 * CCC #145 — Markdown round-trip fidelity: tables. Fork-owned.
 * Split from markdown-fidelity.spec.ts by area so no single file holds a jest worker near its heap limit; put new
 * specs in their own file.
 *
 * Every Markdown reader goes through editor-ext `htmlToMarkdown`, and every Markdown writer through `markdownToHtml`.
 * These pin, through the real server paths (`jsonToMarkdown`, `htmlToJson`), that:
 *  - a table's `<colgroup>` never invents an empty header row (string AND DOM-node input);
 *  - a literal `<br>` in code survives, while a multi-paragraph table cell still exports on one line.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { createRequire } from 'node:module';
import { htmlToMarkdown, markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToHtml, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';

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

/** The jsdom that Turndown (through editor-ext) uses, as html-to-markdown.ts resolves it. */
function turndownJsdom(): new (html: string) => {
  window: { document: { getElementById(id: string): any; querySelectorAll(s: string): ArrayLike<unknown> }; close(): void };
} {
  const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
  const fromTurndown = createRequire(fromEditorExt.resolve('@joplin/turndown/package.json'));
  return fromTurndown('jsdom').JSDOM;
}

describe('colgroup — no phantom header row (#145)', () => {
  const cell = (type: 'tableHeader' | 'tableCell', t: string): Json => ({ type, content: [para(text(t))] });
  const headerTable = doc({
    type: 'table',
    content: [
      { type: 'tableRow', content: [cell('tableHeader', 'H1'), cell('tableHeader', 'H2')] },
      { type: 'tableRow', content: [cell('tableCell', 'a'), cell('tableCell', 'b')] },
    ],
  });
  const expected = '| H1  | H2  |\n| --- | --- |\n| a   | b   |';

  it('the HTML really carries a <colgroup> before the <tbody> (the trigger)', () => {
    expect(jsonToHtml(headerTable)).toMatch(/<colgroup>.*<\/colgroup><tbody>/);
  });

  it('jsonToMarkdown (REST/MCP format=markdown, a DOM-node input) keeps the real header', () => {
    expect(jsonToMarkdown(headerTable)).toBe(expected);
  });

  it('htmlToMarkdown on a string (Copy as Markdown, clipboard) keeps the real header, same as the DOM path', () => {
    const html = jsonToHtml(headerTable);
    expect(htmlToMarkdown(html)).toBe(expected);
    expect(htmlToMarkdownReleasingDom(html)).toBe(htmlToMarkdown(html));
  });

  it('round-trips: the header row comes back as tableHeader cells', () => {
    const back = htmlToJson(md(jsonToMarkdown(headerTable))) as Json;
    const rows = findAll(back, 'tableRow');
    expect(rows).toHaveLength(2);
    expect(rows[0].content?.map((c) => c.type)).toEqual(['tableHeader', 'tableHeader']);
    expect(rows[1].content?.map((c) => c.type)).toEqual(['tableCell', 'tableCell']);
  });

  it('a DOM node it does not own is not mutated (it strips a clone)', () => {
    const JSDOM = turndownJsdom();
    const dom = new JSDOM(`<div id="r">${jsonToHtml(headerTable)}</div>`);
    try {
      const root = dom.window.document.getElementById('r');
      expect(htmlToMarkdown(root)).toBe(expected);
      expect(dom.window.document.querySelectorAll('colgroup')).toHaveLength(1);
    } finally {
      dom.window.close();
    }
  });
});

describe('literal <br> survives outside table rows (#145)', () => {
  it('a code block and inline code keep a literal <br>', () => {
    const page = doc(
      { type: 'codeBlock', attrs: { language: 'html' }, content: [text('line<br>\n<br/>')] },
      para(text('use '), text('<br>', [{ type: 'code' }]), text(' tags')),
    );
    expect(jsonToMarkdown(page)).toBe('```html\nline<br>\n<br/>\n```\n\nuse `<br>` tags');
  });

  it('a table row that only LOOKS like one inside a fence is left alone', () => {
    const page = doc({ type: 'codeBlock', content: [text('| a<br>b |')] });
    expect(jsonToMarkdown(page)).toBe('```\n| a<br>b |\n```');
  });

  it('a multi-paragraph table cell still exports on one line', () => {
    const page = doc({
      type: 'table',
      content: [
        { type: 'tableRow', content: [{ type: 'tableHeader', content: [para(text('H'))] }] },
        { type: 'tableRow', content: [{ type: 'tableCell', content: [para(text('p1')), para(text('p2'))] }] },
      ],
    });
    const markdown = jsonToMarkdown(page);
    expect(markdown).not.toContain('<br>');
    expect(markdown.split('\n')).toEqual(['| H   |', '| --- |', '| p1  p2 |']);
  });
});
