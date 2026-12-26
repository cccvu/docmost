/**
 * CCC #145 — Markdown round-trip fidelity: task lists and toggles. Fork-owned.
 * Split from markdown-fidelity.spec.ts by area so no single file holds a jest worker near its heap limit; put new
 * specs in their own file.
 *
 * These pin, through the real server paths (`jsonToMarkdown`, `htmlToJson`), that:
 *  - a task item keeps its links, code and nested tasks, tight;
 *  - `<details>` converts its children without a new jsdom per child, with the golden output.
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
const marksOf = (node: Json): string[] => findAll(node, 'text').flatMap((t) => (t.marks ?? []).map((m) => m.type));

describe('task lists keep their content (#145)', () => {
  const task = (checked: boolean, ...content: Json[]): Json => ({ type: 'taskItem', attrs: { checked }, content });
  const taskList = (...items: Json[]): Json => ({ type: 'taskList', content: items });
  const linked = doc(
    taskList(
      task(
        false,
        para(
          text('see '),
          text('doc', [{ type: 'link', attrs: { href: 'https://e.org/doc' } }]),
          text(' '),
          text('x', [{ type: 'code' }]),
          text(' '),
          text('b', [{ type: 'bold' }]),
        ),
        taskList(task(true, para(text('child'))), task(false, para(text('child 2')))),
      ),
      task(true, para(text('second'))),
    ),
  );
  const expected = '- [ ] see [doc](https://e.org/doc) `x` **b**\n  - [x] child\n  - [ ] child 2\n- [x] second';

  it('exports links, code, marks and nested tasks, as a tight list', () => {
    expect(jsonToMarkdown(linked)).toBe(expected);
    expect(htmlToMarkdown(jsonToHtml(linked))).toBe(expected);
  });

  it('round-trips: nested taskList, checked state, link and code survive markdownToHtml → htmlToJson', () => {
    const back = htmlToJson(md(jsonToMarkdown(linked))) as Json;
    const lists = findAll(back, 'taskList');
    expect(lists).toHaveLength(2);
    const items = findAll(back, 'taskItem');
    expect(items.map((i) => i.attrs?.checked)).toEqual([false, true, false, true]);
    expect(findAll(lists[1], 'text').map((t) => t.text)).toEqual(['child', 'child 2']);
    expect(marksOf(items[0])).toEqual(expect.arrayContaining(['link', 'code', 'bold']));
    expect(jsonToMarkdown(back)).toBe(expected); // stable on a second trip
  });

  it('plain items are unchanged from before (the existing export shape)', () => {
    const html =
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox" checked></label><div><p>done</p></div></li>' +
      '<li data-type="taskItem" data-checked="false"><label><input type="checkbox"></label><div><p>todo</p></div></li></ul>';
    expect(htmlToMarkdown(html)).toBe('- [x] done\n- [ ] todo');
  });

  it('a two-paragraph item keeps both paragraphs, and a code block in an item keeps its blank line', () => {
    const multi = doc(
      taskList(
        task(false, para(text('p1')), para(text('p2'))),
        task(false, { type: 'codeBlock', content: [text('a\n\n- b')] }),
      ),
    );
    const markdown = jsonToMarkdown(multi);
    expect(markdown).toBe('- [ ] p1\n\n  p2\n- [ ] ```\n  a\n\n  - b\n  ```');
    const back = htmlToJson(md(markdown)) as Json;
    expect(findAll(back, 'paragraph').map((p) => findAll(p, 'text').map((t) => t.text).join(''))).toEqual(
      expect.arrayContaining(['p1', 'p2']),
    );
  });

  it('a toggle with a list inside a task item keeps the list (#756: the blank line that ends the HTML block)', () => {
    const page = doc(
      taskList(
        task(
          false,
          para(text('parent')),
          {
            type: 'details',
            content: [
              { type: 'detailsSummary', content: [text('S')] },
              {
                type: 'detailsContent',
                content: [
                  {
                    type: 'bulletList',
                    content: [
                      { type: 'listItem', content: [para(text('a'))] },
                      { type: 'listItem', content: [para(text('b'))] },
                    ],
                  },
                ],
              },
            ],
          },
        ),
      ),
    );
    const markdown = jsonToMarkdown(page);
    expect(markdown).toContain('<summary>S</summary>\n\n  - a');
    const back = htmlToJson(md(markdown)) as Json;
    const details = findAll(back, 'details');
    expect(details).toHaveLength(1);
    const lists = findAll(details[0], 'bulletList');
    expect(lists).toHaveLength(1);
    expect(findAll(lists[0], 'listItem').map((i) => findAll(i, 'text').map((t) => t.text).join(''))).toEqual(['a', 'b']);
  });
});

describe('<details> converts its children as DOM nodes (#145)', () => {
  // Captured from the pre-#145 string-based rule: the DOM-node rule must not move a byte. Every editor-shaped case is
  // byte-identical through #756 too; only the non-editor 'text nodes and whitespace' case differs (see there). Since
  // #1415 a title's marks are written as HTML tags ('nested').
  const GOLDEN: Array<[string, string, string]> = [
    [
      'snippet',
      '<details><summary>More</summary><div data-type="detailsContent"><p>hidden</p></div></details>',
      '<details>\n<summary>More</summary>\n\nhidden\n\n</details>',
    ],
    [
      'nested',
      '<details open=""><summary data-type="detailsSummary">Outer <strong>b</strong></summary><div data-type="detailsContent"><p>one</p>' +
        '<details><summary data-type="detailsSummary">Inner</summary><div data-type="detailsContent"><p>deep <em>e</em></p><ul><li><p>x</p></li></ul></div></details>' +
        '<p>two</p></div></details>',
      '<details>\n<summary>Outer <strong>b</strong></summary>\n\none\n\n<details>\n<summary>Inner</summary>\n\ndeep _e_\n\n- x\n\n</details>\n\ntwo\n\n</details>',
    ],
    [
      // Not the editor's shape (direct text and block children, no detailsContent). The children are converted once,
      // with Turndown's own block separators, never each alone and glued (` textp1```…```tail`: a fence not on its own
      // line, #756).
      'text nodes and whitespace',
      '<details>  <summary>S  with   space</summary>\n text <p>p1</p><pre><code>a\n  b</code></pre> tail </details>',
      '<details>\n<summary>S with space</summary>\n\n text\n\np1\n\n```\na\n  b\n```\n\ntail\n\n</details>',
    ],
    ['no summary', '<details><p>only</p></details>', '<details>\n\n\nonly\n\n</details>'],
    [
      'in a list',
      '<ul><li><p>a</p><details><summary>s</summary><div data-type="detailsContent"><p>c</p><p>d</p></div></details></li></ul>',
      '- a\n  <details>\n  <summary>s</summary>\n  \n  c\n  \n  d\n  \n  </details>',
    ],
  ];

  it.each(GOLDEN)('%s: same output as before, on both the string and the DOM-node path', (_name, html, expected) => {
    expect(htmlToMarkdown(html)).toBe(expected);
    expect(htmlToMarkdownReleasingDom(html)).toBe(expected);
  });

  it('never hands Turndown a string (= a new, unclosed jsdom in Node) while converting a details-heavy page', () => {
    const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
    const Turndown = fromEditorExt('@joplin/turndown') as { prototype: { turndown: (input: unknown) => string } };
    const inputs: unknown[] = [];
    const real = Turndown.prototype.turndown;
    const spy = jest.spyOn(Turndown.prototype, 'turndown').mockImplementation(function (this: unknown, input: unknown) {
      inputs.push(input);
      return real.call(this, input);
    });
    const toggle = (i: number) =>
      `<details><summary data-type="detailsSummary">T${i}</summary><div data-type="detailsContent"><p>a${i}</p><p>b${i}</p></div></details>`;
    let out: string;
    try {
      out = htmlToMarkdownReleasingDom(Array.from({ length: 10 }, (_, i) => toggle(i)).join(''));
    } finally {
      spy.mockRestore();
    }
    expect(out).toContain('<summary>T9</summary>');
    expect(inputs.length).toBe(1); // the root only: the content is converted once (#756), the summary written (#1415)
    expect(inputs.filter((i) => typeof i === 'string')).toEqual([]);
  });

  // #756: re-converting every child, nested toggles included, doubles the work per nesting level (depth 14 took
  // ~1.5 s, depth 20 minutes). Counted, not timed: every text node Turndown converts goes through its
  // `escape`, so the number of escape calls is the work done. Linear means each extra level adds the same amount.
  it('converts nested toggles in work linear in their depth (counted, not timed)', () => {
    const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
    const Turndown = fromEditorExt('@joplin/turndown') as { prototype: { escape: (s: string) => string } };
    const nested = (depth: number): string => {
      let html = '<p>leaf</p>';
      for (let d = depth; d > 0; d--) {
        html = `<details><summary data-type="detailsSummary">S${d}</summary><div data-type="detailsContent"><p>p${d}</p>${html}</div></details>`;
      }
      return html;
    };
    const work = (depth: number): number => {
      const spy = jest.spyOn(Turndown.prototype, 'escape');
      try {
        htmlToMarkdownReleasingDom(nested(depth));
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    const counts = [4, 5, 6, 7, 8].map(work);
    const steps = counts.slice(1).map((c, i) => c - counts[i]);
    expect(new Set(steps).size).toBe(1); // the same added work per level
    expect(steps[0]).toBe(2); // a level adds 2 text nodes (summary, paragraph), each escaped once, by the root pass
    expect(htmlToMarkdown(nested(2))).toBe(
      '<details>\n<summary>S1</summary>\n\np1\n\n<details>\n<summary>S2</summary>\n\np2\n\nleaf\n\n</details>\n\n</details>',
    );
  });
});
