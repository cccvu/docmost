// PageService's module graph pulls the collab WebSocket stack (lib0 ESM) jest cannot parse; the parse never touches it.
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class {} }));

import { HttpException } from '@nestjs/common';
import * as Y from 'yjs';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { EditorState } from '@tiptap/pm/state';
import { fixTables, TableMap } from '@tiptap/pm/tables';
import { htmlToJson, jsonToNode } from '../../collaboration/collaboration.util';
import { PageService } from '../../core/page/services/page.service';
import { Node as PMNode } from '@tiptap/pm/model';
import { buildPrelimContent, serverSchema } from '../page-write/prelim-content';
import { ALL_NODES_DOC } from './collab-ingress.testkit';
import {
  assertCollabSafeContent,
  checkFormat,
  checkAttribute,
  checkContentJson,
  checkContentJsonSliced,
  checkValue,
  checkYTable,
  COLLAB_LIMITS,
  INT_ATTRS,
  JSON_WALK_SLICE_NODES,
  STRING_ATTRS,
} from './content-rules';

/**
 * #781, the HTTP twin of the collab update guard (ADR 0036). `/v1`, MCP, imports and the conditional write store JSON
 * that only went through `Node.fromJSON`, which checks no structure and no attribute types; every browser that opened
 * the page then silently deleted what the schema forbids (y-tiptap's delete-on-error), or crashed on a non-string URL.
 * Each case has a CONTROL arm (what the pre-#781 parse accepted) and a TREATMENT arm (the refusal, with its code).
 */
const doc = (...content: unknown[]) => ({ type: 'doc', content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, marks?: unknown[]) => (marks ? { type: 'text', text, marks } : { type: 'text', text });

/** What `parseProsemirrorContent` did before #781 for a JSON write: `jsonToNode` must not throw. */
const accepted = (json: unknown) => () => jsonToNode(json as never);
const parse = (json: unknown) => PageService.prototype.parseProsemirrorContent.call(null, json, 'json');

async function refusal(run: () => unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await run();
  } catch (err) {
    if (err instanceof HttpException) return { status: err.getStatus(), body: err.getResponse() as Record<string, unknown> };
    throw err;
  }
  throw new Error('expected a refusal, the content was accepted');
}

/** A document placing a node with `attrs` where the schema allows it. */
function withNode(type: string, attrs: Record<string, unknown>): unknown {
  if (type === 'tableCell' || type === 'tableHeader') {
    return doc({ type: 'table', content: [{ type: 'tableRow', content: [{ type, attrs, content: [p(t('x'))] }] }] });
  }
  if (type === 'mention' || type === 'mathInline' || type === 'status') return doc(p({ type, attrs }));
  if (type === 'callout') return doc({ type, attrs, content: [p(t('x'))] });
  return doc({ type, attrs });
}
const withMark = (type: string, attrs: Record<string, unknown>) => doc(p(t('x', [{ type, attrs }])));

describe('#781 STRING_ATTRS over HTTP JSON: a non-string URL/label is refused before it is stored', () => {
  const entries = [...STRING_ATTRS].map((e) => {
    const [kind, rest] = e.split(' ');
    const [type, attr] = rest.split('.');
    return { e, kind, type, attr };
  });

  it('is not vacuous: covers the link mark and the media nodes the browsers crash on', () => {
    expect(entries.length).toBeGreaterThanOrEqual(18);
    expect(STRING_ATTRS.has('mark link.href')).toBe(true);
    expect(STRING_ATTRS.has('node image.src')).toBe(true);
  });

  it.each(entries)('$e: control accepts an object value; the guard answers 400 content_not_allowed', async ({ kind, type, attr }) => {
    for (const bad of [{ x: 1 }, 7, ['a']]) {
      const json = kind === 'mark' ? withMark(type, { [attr]: bad }) : withNode(type, { [attr]: bad });
      expect(accepted(json)).not.toThrow(); // control: what used to be stored
      const r = await refusal(() => parse(json));
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ code: 'content_not_allowed', rule: 'string-attr' });
    }
    // A string, null and an absent value stay accepted.
    for (const ok of ['https://example.com/x', null]) {
      const json = kind === 'mark' ? withMark(type, { [attr]: ok }) : withNode(type, { [attr]: ok });
      await expect(parse(json)).resolves.toBeDefined();
    }
  });
});

describe('#781 review: table spans and __proto__ over HTTP JSON', () => {
  it('a colspan past the HTML limit (or not an integer) is refused number-attr; an honest span and null are accepted', async () => {
    for (const type of ['tableCell', 'tableHeader']) {
      for (const bad of [1e9, 1001, 0, -1, 1.5, '5']) {
        const json = withNode(type, { colspan: bad });
        expect(accepted(json)).not.toThrow(); // control: stored, and every viewer builds one column per unit
        const r = await refusal(() => parse(json));
        expect(r).toMatchObject({ status: 400, body: { code: 'content_not_allowed', rule: 'number-attr', node: type, attribute: 'colspan' } });
      }
      expect((await refusal(() => parse(withNode(type, { rowspan: 70_000 })))).body).toMatchObject({ rule: 'number-attr', attribute: 'rowspan' });
      for (const ok of [1, 3, 1000, null]) await expect(parse(withNode(type, { colspan: ok, rowspan: ok }))).resolves.toBeDefined();
    }
  });

  it('a root that is not a doc (a bare paragraph stores a root XmlText no browser opens) is refused on both paths', async () => {
    for (const json of [p(t('x')), { type: 'blockquote', content: [p(t('x'))] }]) {
      expect((await refusal(() => parse(json))).body).toMatchObject({ code: 'content_not_allowed', rule: 'schema' });
      expect((await refusal(() => buildPrelimContent(json))).body).toMatchObject({ code: 'content_not_allowed', rule: 'schema' });
    }
    await expect(parse(doc(p(t('x'))))).resolves.toBeDefined();
  });

  const cell = (colspan: unknown, rowspan: unknown = 1) => ({ type: 'tableCell', attrs: { colspan, rowspan }, content: [p(t('x'))] });
  const table = (...rows: unknown[][]) => doc({ type: 'table', content: rows.map((cells) => ({ type: 'tableRow', content: cells })) });

  it('a table wider than 1000 columns, over 2500 rows or past 50,000 columns × rows is refused table-size, though each cell span is in range', async () => {
    const cases: Array<[string, unknown]> = [
      ['two cells of colspan 600 in one row', table([cell(600), cell(600)])],
      ['a rowspan carrying 600 columns into a row with another 600', table([cell(600, 2)], [cell(600)])],
      ['51 rows under a 1000-column cell (fixTables would pad them to 51,000 cells)', table([cell(1000)], ...Array.from({ length: 50 }, () => [cell(1)]))],
      ['2501 one-cell rows (findWidth is quadratic in rows once a cell spans rows)', table([cell(1, 2)], ...Array.from({ length: 2500 }, () => [cell(1)]))],
    ];
    for (const [name, json] of cases) {
      expect(accepted(json)).not.toThrow(); // control: stored, and prosemirror-tables builds a width × rows map
      const r = await refusal(() => parse(json));
      expect({ name, ...r }).toMatchObject({ name, status: 400, body: { code: 'content_not_allowed', rule: 'table-size', node: 'table' } });
      expect((await refusal(() => buildPrelimContent(json))).body).toMatchObject({ rule: 'table-size' });
    }
    await expect(parse(table([cell(500), cell(500)], [cell(1, 3), cell(999)]))).resolves.toBeDefined();
    // A rowspan stops counting once its rows end: 1000 columns wide, not 1600.
    await expect(parse(table([cell(600, 2)], [cell(400)], [cell(1000)]))).resolves.toBeDefined();
    // A long honest table with many vertical merges.
    const merged = Array.from({ length: 400 }, (_, i) => (i % 2 === 0 ? [cell(1, 2), cell(10)] : [cell(10)]));
    await expect(parse(table(...merged))).resolves.toBeDefined();
    await expect(parse(table([cell(1000)], ...Array.from({ length: 49 }, () => [cell(1)])))).resolves.toBeDefined(); // exactly 50,000
    await expect(parse(table(...Array.from({ length: 2500 }, () => [cell(1), cell(1)])))).resolves.toBeDefined(); // 2500 rows
  });

  it('oracle: on the largest accepted shapes, every editor\'s fixTables pads at most 50,000 cells, in milliseconds', async () => {
    const shapes = [table([cell(1000)], ...Array.from({ length: 49 }, () => [cell(1)])), table([cell(1, 2)], ...Array.from({ length: 2499 }, () => [cell(19)]))];
    for (const json of shapes) {
      const node = await parse(json).then(() => jsonToNode(json as never));
      const state = EditorState.create({ doc: node });
      // The cell count below is the oracle. The time bound only catches a pathological (orders-of-magnitude) regression,
      // so it is loose for shared runners (#567) and reads the monotonic clock.
      const started = performance.now();
      const tr = fixTables(state);
      const after = tr ? tr.doc : node;
      let cells = 0;
      after.descendants((n) => {
        if (n.type.name === 'tableCell' || n.type.name === 'tableHeader') cells++;
        return true;
      });
      after.descendants((n) => {
        if (n.type.name === 'table') expect(TableMap.get(n).width * TableMap.get(n).height).toBeLessThanOrEqual(COLLAB_LIMITS.tableCells);
        return n.type.name !== 'table';
      });
      expect(cells).toBeLessThanOrEqual(COLLAB_LIMITS.tableCells);
      expect(performance.now() - started).toBeLessThan(10_000);
    }
  });

  it('the HTTP extent equals the extent of what is stored: a null span is the default 1, never 0', async () => {
    const stored = (json: unknown) => checkYTable(prosemirrorJSONToYDoc(serverSchema(), json, 'default').getXmlFragment('default').get(0) as Y.XmlElement);
    const nullRow = (n: number) => table(Array.from({ length: n }, () => cell(null, null)));
    const cases: unknown[] = [nullRow(1500), nullRow(1000), table([cell(null), cell(600)], [cell(500, null)]), table([cell(999), cell(null)])];
    for (const json of cases) {
      let httpRefused = false;
      try {
        await parse(json);
      } catch (err) {
        httpRefused = ((err as HttpException).getResponse() as Record<string, unknown>).rule === 'table-size';
      }
      const storedVerdict = stored(json)?.rule === 'table-size';
      expect({ json: JSON.stringify(json).slice(0, 80), httpRefused }).toEqual({ json: JSON.stringify(json).slice(0, 80), httpRefused: storedVerdict });
    }
    expect((await refusal(() => parse(nullRow(1500)))).body).toMatchObject({ rule: 'table-size' }); // 1500 columns once stored
  });

  it('HTML spans parse as a browser reads them (clamped integers), so an honest paste stays accepted; a too-wide table does not', async () => {
    const spans = (html: string) => {
      const out: unknown[] = [];
      JSON.stringify(htmlToJson(html), (k, v) => (k === 'attrs' && v && 'colspan' in v ? (out.push([v.colspan, v.rowspan]), v) : v));
      return out;
    };
    const html = '<table><tr><td colspan="100%">a</td><td colspan="">b</td><td colspan=" 2">c</td><td colspan="2.5" rowspan="0">d</td><td colspan="5000">e</td></tr></table>';
    expect(spans(html)).toEqual([[100, 1], [1, 1], [2, 1], [2, 1], [1000, 1]]); // parseInt, as a browser reads it
    // 100 + 1 + 2 + 2 + 1000 is 1105 columns: refused as a table, not as a span.
    expect((await refusal(() => parse(htmlToJson(html)))).body).toMatchObject({ rule: 'table-size' });
    const honest = '<table><tr><td colspan="100%">a</td><td colspan=" 2">b</td><td rowspan="x">c</td></tr><tr><td>d</td></tr></table>';
    await expect(parse(htmlToJson(honest))).resolves.toBeDefined();
    // rowspan parity (#794): editor-ext's clamp (CELL_SPAN_LIMITS.rowspan, safe-spans.ts) equals INT_ATTRS's maximum. A
    // raised clamp fails the value; a lowered INT_ATTRS refuses the parse (number-attr), locking an honest paste's editor.
    const tall = '<table><tr><td rowspan="70000">a</td></tr></table>';
    expect(spans(tall)).toEqual([[1, 65534]]);
    expect(INT_ATTRS.get('node tableCell.rowspan')).toEqual([1, 65534]);
    await expect(parse(htmlToJson(tall))).resolves.toBeDefined();
    const wide = '<table><tr>' + '<td colspan="1000">x</td>'.repeat(3) + '</tr></table>';
    expect((await refusal(() => parse(htmlToJson(wide)))).body).toMatchObject({ rule: 'table-size' });
  });

  it('a JSON attrs key "__proto__" (an own property after JSON.parse) is refused attr-kind', async () => {
    const json = JSON.parse('{"type":"doc","content":[{"type":"image","attrs":{"src":"/x.png","__proto__":{"src":{"evil":1}}}}]}');
    const r = await refusal(() => parse(json));
    expect(r).toMatchObject({ status: 400, body: { code: 'content_not_allowed', rule: 'attr-kind' } });
    expect(checkAttribute('image', '__proto__', ['x'])).toMatchObject({ rule: 'attr-kind', node: 'image' });
  });
});

describe('#781 structure over HTTP JSON: what y-tiptap would delete on every peer is refused (its rule, not Node.check())', () => {
  const cases: Array<[string, unknown]> = [
    ['bold in a codeBlock', doc({ type: 'codeBlock', content: [t('x', [{ type: 'bold' }])] })],
    ['a paragraph in a paragraph', doc(p(p(t('x'))))],
    ['a listItem whose first child is a bulletList', doc({ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [p(t('x'))] }] }] }] })],
    ['a second detailsSummary', doc({ type: 'details', content: [{ type: 'detailsSummary', content: [t('a')] }, { type: 'detailsSummary', content: [t('b')] }, { type: 'detailsContent', content: [p()] }] })],
    ['an image (block) inside a paragraph', doc(p({ type: 'image', attrs: { src: '/x.png' } }))],
  ];
  it.each(cases)('%s: control accepts; the guard answers 400 content_not_allowed (rule schema)', async (_name, json) => {
    expect(accepted(json)).not.toThrow();
    const r = await refusal(() => parse(json));
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'content_not_allowed', rule: 'schema' });
  });

  it('the conditional/replace write path (buildPrelimContent) refuses the same content', async () => {
    for (const [, json] of cases) {
      const r = await refusal(() => buildPrelimContent(json));
      expect(r).toMatchObject({ status: 400, body: { code: 'content_not_allowed' } });
    }
  });
});

describe('#781 depth and values over HTTP JSON', () => {
  const nested = (depth: number): unknown => {
    let node: unknown = p(t('deep'));
    for (let i = 0; i < depth; i++) node = { type: 'blockquote', content: [node] };
    return doc(node);
  };

  it(`element depth beyond ${COLLAB_LIMITS.elementDepth} is 422 content_too_complex (ADR 0031's refusal), the honest maximum passes`, async () => {
    expect(accepted(nested(300))).not.toThrow(); // control
    const r = await refusal(() => parse(nested(300)));
    expect(r).toMatchObject({ status: 422, body: { code: 'content_too_complex' } });
    expect(r.body).not.toHaveProperty('reason');
    await expect(parse(nested(COLLAB_LIMITS.elementDepth - 3))).resolves.toBeDefined();
  });

  it('a deeply nested attribute or mark value is 400 (value-depth); 100k deep does not overflow the walk', async () => {
    const deepValue = JSON.parse('{"a":'.repeat(100_000) + '1' + '}'.repeat(100_000));
    for (const json of [
      doc({ type: 'image', attrs: { src: '/x.png', alt: deepValue } }),
      doc(p(t('x', [{ type: 'textStyle', attrs: { color: deepValue } }]))),
    ]) {
      const r = await refusal(() => parse(json));
      expect(r).toMatchObject({ status: 400, body: { code: 'content_not_allowed', rule: 'value-depth' } });
    }
  });

  it('the refusal names schema ids only, never a value', async () => {
    const r = await refusal(() => parse(withMark('link', { href: { secret: 'TOKEN-123' } })));
    expect(JSON.stringify(r.body)).not.toContain('TOKEN-123');
  });
});

describe('#781 false positives over HTTP: honest content stays accepted', () => {
  it('a document holding every node and mark passes (and `.check()`s)', async () => {
    await expect(parse(ALL_NODES_DOC)).resolves.toBe(ALL_NODES_DOC);
    expect(() => buildPrelimContent(ALL_NODES_DOC)).not.toThrow();
  });

  it('HTML-derived content passes (lists, tables with marks, headings with links, details, columns)', async () => {
    const html =
      '<h2><a href="https://e.x">link <strong>bold</strong></a></h2><ul><li><p>a</p><ul><li><p>b</p></li></ul></li></ul>' +
      '<table><tr><th><p><em>h</em></p></th></tr><tr><td><p><code>c</code></p></td></tr></table>' +
      '<pre><code>x = 1</code></pre><blockquote><p>q</p></blockquote><ol><li><p>1</p></li></ol>';
    await expect(parse(htmlToJson(html))).resolves.toBeDefined();
  });

  it('mutually exclusive marks on one text (code beside bold, as concurrent edits leave them) are accepted: y-tiptap deletes nothing for them', async () => {
    const json = doc(p(t('both', [{ type: 'code' }, { type: 'bold' }])), { type: 'heading', attrs: { level: 2 }, content: [t('h', [{ type: 'link', attrs: { href: '/x' } }, { type: 'code' }])] });
    expect(() => PMNode.fromJSON(serverSchema(), json).check()).toThrow(/Invalid collection of marks/); // the rule NOT applied
    await expect(parse(json)).resolves.toBe(json);
    expect(() => buildPrelimContent(json)).not.toThrow();
  });

  it('an emptied container (a list with no items, as concurrent deletes leave one) is accepted: y-tiptap drops it, losing nothing', async () => {
    const json = doc({ type: 'bulletList' }, { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell' }] }] }, p(t('kept')));
    await expect(parse(json)).resolves.toBe(json);
    expect(() => buildPrelimContent(json)).not.toThrow();
  });

  it('an unknown node type keeps the pre-#781 behaviour on the parse path: stripped by jsonToNode, not refused, and what the parse returns is the stripped tree every consumer rebuilds strictly (#794)', async () => {
    // jsonToNode's strip is in place, so the raw JSON the parse returns is already stripped. Were it a copy, the raw
    // JSON would pass the non-strict check and the strict rebuild (buildPrelimContent, toYdoc) would throw AFTER
    // PageService.update's row write: a 500 relayed as "may have been applied".
    const cases = [
      doc(p(t('x')), { type: 'mysteryNode' }),
      doc({ type: 'blockquote', content: [{ type: 'mysteryNode', content: [p(t('y'))] }] }),
      doc(p({ type: 'mysteryInline', content: [t('z')] })),
    ];
    for (const json of cases) {
      const out = await parse(json);
      expect(JSON.stringify(out)).not.toMatch(/mystery/);
      expect(() => buildPrelimContent(out)).not.toThrow();
    }
  });

  it('an unknown mark stays upstream\'s refusal (400 "Invalid content format"), not content_not_allowed', async () => {
    const r = await refusal(() => parse(doc(p(t('x', [{ type: 'mysteryMark' }])))));
    expect(r.status).toBe(400);
    expect(r.body).not.toMatchObject({ code: 'content_not_allowed' });
    expect(JSON.stringify(r.body)).toContain('Invalid content format');
  });
});

describe('#781 checkValue / checkFormat (shared by the collab guard)', () => {
  const deep = (n: number): unknown => {
    let v: unknown = 1;
    for (let i = 0; i < n; i++) v = { a: v };
    return v;
  };
  it('depth: the honest maximum and the bound pass, one deeper is value-depth', () => {
    expect(checkValue(deep(2))).toBeNull();
    expect(checkValue(deep(COLLAB_LIMITS.valueDepth))).toBeNull();
    expect(checkValue(deep(COLLAB_LIMITS.valueDepth + 1))).toBe('value-depth');
  });
  it('size, binary, bigint and a re-prototyped object are refused', () => {
    expect(checkValue(new Array(COLLAB_LIMITS.valueEntries + 1).fill(1))).toBe('value-size');
    expect(checkValue(new Uint8Array(3))).toBe('value-kind');
    expect(checkValue(BigInt(1))).toBe('value-kind');
    expect(checkValue(Object.setPrototypeOf({ a: 1 }, { href: { x: 1 } }))).toBe('value-kind');
    expect(checkValue({ a: [1, 'x', null, undefined, true, { b: 2.5 }] })).toBeNull();
  });
  it('format keys: a null value ends any mark; unknown and hashed self-excluding marks are refused', () => {
    expect(checkFormat('evilMark', null)).toBeNull();
    expect(checkFormat('bold', null)).toBeNull();
    expect(checkFormat('evilMark', {})).toMatchObject({ rule: 'unknown-mark' });
    expect(checkFormat('evilMark--ABCDEFGH', {})).toMatchObject({ rule: 'unknown-mark' });
    expect(checkFormat('__proto__', { bold: {} })).toMatchObject({ rule: 'unknown-mark' });
    expect(checkFormat('bold--ABCDEFGH', {})).toMatchObject({ rule: 'hashed-mark', mark: 'bold' });
    expect(checkFormat('bold', {})).toBeNull();
    expect(checkFormat('bold', true)).toBeNull(); // a non-object mark value is harmless (computeAttrs reads defaults)
    expect(checkFormat('link', { href: { x: 1 } })).toMatchObject({ rule: 'string-attr', mark: 'link', key: 'href' });
  });
});

describe('wiki-v2 #1016 checkContentJson: the JSON half of the HTTP twin (what an import is held to)', () => {
  const cell = (colspan: unknown, rowspan: unknown = 1, attrs: Record<string, unknown> = {}) => ({
    type: 'tableCell',
    attrs: { colspan, rowspan, ...attrs },
    content: [p(t('x'))],
  });
  const table = (...rows: unknown[][]) => doc({ type: 'table', content: rows.map((cells) => ({ type: 'tableRow', content: cells })) });
  const nested = (depth: number): unknown => {
    let node: unknown = p(t('deep'));
    for (let i = 0; i < depth; i++) node = { type: 'blockquote', content: [node] };
    return doc(node);
  };
  /** What the full twin answers: the violation it refuses with, `element-depth` for its 422, or null. */
  const twin = (json: unknown): Record<string, unknown> | null => {
    try {
      assertCollabSafeContent(json);
      return null;
    } catch (err) {
      if ((err as HttpException).getStatus() === 422) return { rule: 'element-depth' };
      const body = (err as HttpException).getResponse() as Record<string, unknown>;
      return { rule: body.rule, ...(body.node ? { node: body.node } : {}), ...(body.attribute ? { key: body.attribute } : {}) };
    }
  };

  const refused: Array<[string, unknown, Record<string, unknown>]> = [
    ['two cells of colspan 600 in one row', table([cell(600), cell(600)]), { rule: 'table-size', node: 'table' }],
    ['2501 one-cell rows', table(...Array.from({ length: 2501 }, () => [cell(1)])), { rule: 'table-size', node: 'table' }],
    ['a rowspan carrying 600 columns into a row with another 600', table([cell(600, 2)], [cell(600)]), { rule: 'table-size', node: 'table' }],
    ['51 rows under a 1000-column cell', table([cell(1000)], ...Array.from({ length: 50 }, () => [cell(1)])), { rule: 'table-size', node: 'table' }],
    ['a table below the top level, past the bound', doc({ type: 'blockquote', content: [table([cell(600), cell(600)]).content[0]] }), { rule: 'table-size', node: 'table' }],
    ['a 10,001-entry colwidth', table([cell(1, 1, { colwidth: new Array(10_001).fill(1) })]), { rule: 'value-size', node: 'tableCell', key: 'colwidth' }],
    ['element depth 129', nested(129), { rule: 'element-depth' }],
  ];

  it.each(refused)('%s: refused with the rule the full twin refuses it with, sliced or not', async (_name, json, expected) => {
    expect(checkContentJson(json)).toEqual(expected);
    expect(await checkContentJsonSliced(json)).toEqual(expected);
    expect(twin(json)).toEqual(expected);
  });

  it('honest content is accepted: the largest accepted tables, every node and mark, the honest depth maximum', async () => {
    const accepted: unknown[] = [
      table([cell(1000)], ...Array.from({ length: 49 }, () => [cell(1)])), // exactly 50,000
      table(...Array.from({ length: 50 }, () => Array.from({ length: 1000 }, () => cell(1)))), // 1000 × 50
      table(...Array.from({ length: 1000 }, () => Array.from({ length: 50 }, () => cell(1)))), // 50 × 1000
      table([cell(600, 2)], [cell(400)], [cell(1000)]), // a rowspan stops counting once its rows end
      table([cell(null, null)]),
      ALL_NODES_DOC,
      nested(COLLAB_LIMITS.elementDepth - 3),
    ];
    for (const json of accepted) {
      expect(checkContentJson(json)).toBeNull();
      expect(await checkContentJsonSliced(json)).toBeNull();
      expect(twin(json)).toBeNull();
    }
  });

  /** Nodes in a ProseMirror JSON tree (every object with a `type`), or only those of `type`. */
  function countNodes(json: unknown, type?: string): number {
    if (!json || typeof json !== 'object') return 0;
    const node = json as { type?: unknown; content?: unknown[] };
    const own = typeof node.type === 'string' && (type === undefined || node.type === type) ? 1 : 0;
    return own + (Array.isArray(node.content) ? node.content.reduce<number>((n, c) => n + countNodes(c, type), 0) : 0);
  }

  /** The sliced check's verdict, and how many event-loop turns other work got while it ran. */
  async function slicedWithTurns(json: unknown): Promise<{ verdict: unknown; turns: number }> {
    let turns = 0;
    let done = false;
    const count = () => {
      if (done) return;
      turns++;
      setImmediate(count);
    };
    setImmediate(count);
    const verdict = await checkContentJsonSliced(json);
    done = true;
    return { verdict, turns };
  }

  it('wiki-v2 #1119: the sliced check lets the event loop run every JSON_WALK_SLICE_NODES nodes', async () => {
    // 4N paragraphs, each with a text node: 8N + 1 nodes, walked twice (values and depth, then tables)
    const big = doc(...Array.from({ length: 4 * JSON_WALK_SLICE_NODES }, (_, i) => p(t(`line ${i}`))));
    const { verdict, turns } = await slicedWithTurns(big);
    expect(verdict).toBeNull();
    // each walk yields once per JSON_WALK_SLICE_NODES nodes, and each yield is two event-loop turns (two setImmediate
    // hops); a walk that stopped yielding would leave about half of these
    const yields = 2 * Math.floor((8 * JSON_WALK_SLICE_NODES + 1) / JSON_WALK_SLICE_NODES);
    expect(turns).toBeGreaterThanOrEqual(2 * yields - 2);
  });

  it('wiki-v2 #1119: a table\'s cells count toward the slice, so a document of tables yields for them too', async () => {
    // 8 tables of exactly N cells (each with a paragraph and a text node): each table's map is one step over its N
    // cells, crossing exactly one slice boundary
    const tables = 8;
    const width = 64;
    const rows = JSON_WALK_SLICE_NODES / width;
    const grid = () => table(...Array.from({ length: rows }, () => Array.from({ length: width }, () => cell(1)))).content[0];
    const big = doc(...Array.from({ length: tables }, grid));
    const cells = tables * JSON_WALK_SLICE_NODES;
    const nodes = countNodes(big);
    expect(countNodes(big, 'tableCell') + countNodes(big, 'tableHeader')).toBe(cells);
    const { verdict, turns } = await slicedWithTurns(big);
    expect(verdict).toBeNull();
    expect(checkContentJson(big)).toBeNull();
    // the values walk yields once per JSON_WALK_SLICE_NODES nodes, the table walk once per JSON_WALK_SLICE_NODES nodes
    // plus cells; were the cells not counted, the table walk would yield `tables` fewer times (2 turns each)
    const yields = Math.floor(nodes / JSON_WALK_SLICE_NODES) + Math.floor((nodes + cells) / JSON_WALK_SLICE_NODES);
    expect(turns).toBeGreaterThanOrEqual(2 * yields - 2);
  });

  it.each(refused)('%s, after 3 slices of honest paragraphs: the same verdict sliced or not', async (_name, json, expected) => {
    // the violation sits past several JSON_WALK_SLICE_NODES yields, so the sliced walk is compared after it resumed
    const lead = Array.from({ length: 3 * JSON_WALK_SLICE_NODES }, (_, i) => p(t(`line ${i}`)));
    const late = doc(...lead, ...(json as { content: unknown[] }).content);
    expect(checkContentJson(late)).toEqual(expected);
    expect(await checkContentJsonSliced(late)).toEqual(expected);
  });

  it.each(refused)('%s, after 3 tables of one slice of cells each: the same verdict sliced or not', async (_name, json, expected) => {
    // each table's cell map crosses a slice boundary, so the sliced walk is compared after it resumed from a cell yield
    const width = 64;
    const rows = JSON_WALK_SLICE_NODES / width;
    const grid = () => table(...Array.from({ length: rows }, () => Array.from({ length: width }, () => cell(1)))).content[0];
    const late = doc(...Array.from({ length: 3 }, grid), ...(json as { content: unknown[] }).content);
    expect(checkContentJson(late)).toEqual(expected);
    expect(await checkContentJsonSliced(late)).toEqual(expected);
  });

  it('a table past one slice of cells: the same verdict sliced or not, honest and over the extent', async () => {
    // 2 × JSON_WALK_SLICE_NODES cells: the table walk itself reaches its yield
    const width = 50;
    const rows = Math.ceil((2 * JSON_WALK_SLICE_NODES) / width);
    const honest = table(...Array.from({ length: rows }, () => Array.from({ length: width }, () => cell(1))));
    expect(checkContentJson(honest)).toBeNull();
    expect(await checkContentJsonSliced(honest)).toBeNull();
    const over = table(...Array.from({ length: rows }, () => Array.from({ length: width }, () => cell(1))), [cell(1000)]);
    const expected = { rule: 'table-size', node: 'table' };
    expect(checkContentJson(over)).toEqual(expected);
    expect(await checkContentJsonSliced(over)).toEqual(expected);
  });

  it('checks values and extents only: structure is left to the parser that built the JSON', () => {
    // a paragraph in a paragraph breaks the schema (the full twin's structure rule), but no value or extent rule
    expect(twin(doc(p(p(t('x')))))).toEqual({ rule: 'schema', node: 'paragraph' });
    expect(checkContentJson(doc(p(p(t('x')))))).toBeNull();
  });
});

// #1493: jsonb reads a number back in full decimal, so JSON content whose exponent-form numbers would expand past the
// budget is refused 422 before anything is stored; legitimate scientific numbers and anything under it are kept.
describe('#1493 assertCollabSafeContent: the jsonb number budget', () => {
  const cellWidths = (colwidth: number[]) => withNode('tableCell', { colspan: 1, rowspan: 1, colwidth });
  const OVER = new Array(213).fill(1e308); // 213 × 309 = 65,817 characters, past 65,536
  const AT = [...new Array(212).fill(1e308), 1e27]; // exactly 65,536

  it.each([
    ['the page parse (create, update, updatePageContent)', (json: unknown) => parse(json)],
    ['the strict preliminary-content build', (json: unknown) => assertCollabSafeContent(json, { strict: true })],
  ])('%s: over the budget is 422 content_too_complex', async (_n, run) => {
    const r = await refusal(() => run(cellWidths(OVER)));
    expect(r).toMatchObject({ status: 422, body: { code: 'content_too_complex', reason: 'number_budget' } });
  });

  it('exactly at the budget, and legitimate scientific numbers, are accepted unchanged', async () => {
    expect(() => assertCollabSafeContent(cellWidths(AT))).not.toThrow();
    const sci = cellWidths([6.02e23, 1e-7, 120]);
    expect(() => assertCollabSafeContent(sci)).not.toThrow();
    expect(JSON.stringify(await parse(sci))).toContain('[6.02e+23,1e-7,120]');
  });
});
