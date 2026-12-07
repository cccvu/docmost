jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase() }));

import { load } from 'cheerio';
import { htmlToJson } from '../../collaboration/collaboration.util';
import { normalizeImportHtml } from '../../integrations/import/utils/import-formatter';
import { convertNotionTodoLists } from './notion-todo';

/**
 * wiki-v2 issue 1053: Notion to-do lists keep their nesting, their own checked state, their inline marks and the
 * blocks nested under them (notion-todo.ts, reached through `notionFormatter`).
 */

const BOX = (on: boolean) => `<div class="checkbox checkbox-${on ? 'on' : 'off'}"></div>`;
const ITEM = (on: boolean, text: string, indented = '') =>
  `<li>${BOX(on)} <span class="to-do-children-${on ? 'checked' : 'unchecked'}">${text}</span><div class="indented">${indented}</div></li>`;
const LIST = (...items: string[]) => `<ul class="to-do-list">${items.join('')}</ul>`;

/** The page body after the Notion pass, as the formatter leaves it for `htmlToJson`. */
function convert(body: string, passes = 1): string {
  const $ = load(`<html><body>${body}</body></html>`);
  for (let i = 0; i < passes; i++) normalizeImportHtml($, $.root());
  return $('body').html()!;
}

/** A plain outline of the converted document: node types, task state and text, ignoring ids. */
function outline(node: any): any {
  if (node.type === 'text') return node.marks?.length ? { text: node.text, marks: node.marks.map((m: any) => m.type) } : node.text;
  const out: any = { t: node.type };
  if (node.type === 'taskItem') out.checked = node.attrs.checked;
  if (node.content) out.c = node.content.map(outline);
  return out;
}
const docOf = (html: string) => htmlToJson(html).content.map(outline);

const item = (checked: boolean, ...c: any[]) => ({ t: 'taskItem', checked, c });
const para = (...c: any[]) => ({ t: 'paragraph', c });

describe('convertNotionTodoLists (wiki-v2 issue 1053)', () => {
  it('the golden fixture shape: a nested list stays under its parent, and the parent keeps its own checked state', () => {
    const html = convert(
      LIST(ITEM(true, 'Finished'), ITEM(false, 'Open', LIST(ITEM(true, 'Nested finished'), ITEM(false, 'Nested open')))) +
        LIST(ITEM(false, 'Second')),
    );
    expect(docOf(html)).toEqual([
      {
        t: 'taskList',
        c: [
          item(true, para('Finished')),
          item(
            false,
            para('Open'),
            { t: 'taskList', c: [item(true, para('Nested finished')), item(false, para('Nested open'))] },
          ),
        ],
      },
      { t: 'taskList', c: [item(false, para('Second'))] },
    ]);
  });

  it("a parent's checked state is its own box only (a checked child never checks it)", () => {
    const html = convert(LIST(ITEM(false, 'Parent', LIST(ITEM(true, 'Child')))));
    const items = [...load(html)('li[data-type=taskItem]').toArray()].map((li) => load(html)(li).attr('data-checked'));
    expect(items).toEqual(['false', 'true']);
  });

  it('the real export shape (one list per item, wrapped in display:contents divs) nests correctly', () => {
    const wrap = (inner: string) => `<div style="display:contents">${inner}</div>`;
    const html = convert(
      wrap(
        LIST(
          `<li>${BOX(false)} <span class="to-do-children-unchecked">Top</span><div class="indented">${wrap(
            LIST(ITEM(true, 'Child one')),
          )}${wrap(LIST(ITEM(false, 'Child two')))}</div></li>`,
        ),
      ),
    );
    const top = docOf(html);
    expect(top).toHaveLength(1);
    const topItem = top[0].c[0];
    expect(topItem.checked).toBe(false);
    expect(topItem.c[0]).toEqual(para('Top'));
    const nested = topItem.c.slice(1);
    expect(nested.map((n: any) => n.t)).toEqual(['taskList', 'taskList']);
    expect(nested.map((n: any) => [n.c[0].checked, n.c[0].c[0].c[0]])).toEqual([
      [true, 'Child one'],
      [false, 'Child two'],
    ]);
  });

  it('a non-to-do block under a to-do (paragraph, image) survives', () => {
    const html = convert(
      LIST(ITEM(false, 'Parent', '<p>Detail paragraph</p><figure class="image"><img src="a.png"/></figure>')),
    );
    const flat = JSON.stringify(htmlToJson(html));
    expect(flat).toContain('Detail paragraph');
    expect(flat).toContain('"type":"image"');
    // the item's content comes from its first <div>, which must hold the text paragraph first
    expect(docOf(html)[0].c[0].c[0]).toEqual(para('Parent'));
  });

  it('inline marks in the to-do text survive', () => {
    const html = convert(LIST(ITEM(false, 'Buy <strong>milk</strong> at <a href="https://example.com/x">the shop</a>')));
    const p = docOf(html)[0].c[0].c[0];
    expect(p.c).toEqual([
      'Buy ',
      { text: 'milk', marks: ['bold'] },
      ' at ',
      { text: 'the shop', marks: ['link'] },
    ]);
  });

  it('normalizing twice gives the output of normalizing once', () => {
    const body = LIST(ITEM(true, 'A'), ITEM(false, 'B', LIST(ITEM(true, '<em>C</em>')) + '<p>note</p>'));
    expect(convert(body, 2)).toBe(convert(body, 1));
  });

  it('a list that is not a Notion to-do list is untouched', () => {
    const $ = load(
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked><span></span></label><div><p>x</p></div></li></ul>',
    );
    const before = $.html();
    convertNotionTodoLists($, $.root());
    expect($.html()).toBe(before);
  });

  it('an item with no text span still converts (empty paragraph)', () => {
    const $ = load(`<ul class="to-do-list"><li>${BOX(true)}</li></ul>`);
    convertNotionTodoLists($, $.root());
    expect($('li[data-type=taskItem]').attr('data-checked')).toBe('true');
    expect($('li[data-type=taskItem] > div > p')).toHaveLength(1);
  });
});
