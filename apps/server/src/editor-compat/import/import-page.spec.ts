import { TiptapTransformer } from '@hocuspocus/transformer';
import * as Y from 'yjs';
import { htmlToJson, jsonToText, tiptapExtensions } from '../../collaboration/collaboration.util';
import { getProsemirrorContent } from '../../common/helpers/prosemirror/utils';
import { ImportService } from '../../integrations/import/services/import.service';
import { importPageFromJson, pageContentOrDefault, splitImportTitle } from './import-page';

/**
 * wiki-v2 issue 1032: an imported page's stored forms built in the converter child (import-page.ts) are what the
 * import loops built on the main thread: upstream's title split and default content (copied, compared here with the
 * originals), `jsonToText`, and `ImportService.createYdoc`'s Yjs state.
 */
const service = new ImportService({} as any, {} as any, {} as any, {} as any, {} as any);

const corpus = [
  '<h1>Title</h1><p>Body</p>',
  '<h2>Second level</h2><p>Body</p>',
  '<h1>  </h1><p>blank title</p>',
  '<h1>Only a title</h1>',
  '<p>No heading</p><h1>Later</h1>',
  '<h1><strong>Bold</strong> title</h1><ul><li><p>item</p></li></ul>',
  '',
];

describe('import-page: the stored forms of an imported page', () => {
  it.each(corpus.flatMap((html) => [true, false].map((any) => [html, any] as const)))(
    '%j (any heading level: %s): title, content, text and Yjs state as upstream built them',
    (html, anyHeadingLevel) => {
      const json = htmlToJson(html); // once: its unique ids are random
      const ref = service.extractTitleAndRemoveHeading(getProsemirrorContent(structuredClone(json)), { anyHeadingLevel });
      const out = importPageFromJson(structuredClone(json), { anyHeadingLevel });
      expect(out.title).toEqual(ref.title);
      expect(out.content).toEqual(ref.prosemirrorJson);
      expect(out.textContent).toBe(jsonToText(ref.prosemirrorJson));
      const doc = new Y.Doc();
      Y.applyUpdate(doc, out.ydoc);
      expect(TiptapTransformer.fromYdoc(doc, 'default')).toEqual(
        TiptapTransformer.fromYdoc(TiptapTransformer.toYdoc(ref.prosemirrorJson, 'default', tiptapExtensions), 'default'),
      );
    },
  );

  it('the copies are upstream’s functions (default content, title split)', () => {
    expect(pageContentOrDefault(null)).toEqual(getProsemirrorContent(null));
    expect(pageContentOrDefault(undefined)).toEqual(getProsemirrorContent(undefined));
    const state = { type: 'doc', content: [{ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'x' }] }] };
    for (const opts of [undefined, {}, { anyHeadingLevel: true }]) {
      expect(splitImportTitle(structuredClone(state), opts)).toEqual(service.extractTitleAndRemoveHeading(structuredClone(state), opts));
    }
  });
});

/**
 * wiki-v2 #1016: the engine checks the JSON the child returns (import-format-engine.ts `parseImportPage`), and relies on
 * the Yjs state being built from that very object, so the content rules hold for both forms. Pinned on inputs past the
 * rules too: the Yjs state is exactly `toYdoc` of the returned content, and the content is not changed after the build.
 */
describe('wiki-v2 #1016: the Yjs state is built from the very content the child returns', () => {
  const row = (cells: string) => `<tr>${cells}</tr>`;
  const cell = (attrs: Record<string, unknown>) => ({ type: 'tableCell', attrs, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] });
  const tableJson = (...cells: Array<Record<string, unknown>>) => ({ type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content: cells.map(cell) }] }] });
  const inputs: Array<[string, () => unknown]> = [
    ['colspan 600 + 600', () => htmlToJson(`<table>${row('<td colspan="600">a</td><td colspan="600">b</td>')}</table>`)],
    ['2501 rows', () => htmlToJson(`<table>${row('<td>a</td>').repeat(2501)}</table>`)],
    ['a 10,001-entry colwidth', () => htmlToJson(`<table>${row(`<td colwidth="${new Array(10_001).fill(1).join(',')}">a</td>`)}</table>`)],
    ['130 nested blockquotes', () => htmlToJson('<blockquote>'.repeat(130) + '<p>deep</p>' + '</blockquote>'.repeat(130))],
    ['colwidth="a"', () => htmlToJson(`<table>${row('<td colwidth="a">a</td>')}</table>`)],
    ['null spans', () => tableJson({ colspan: null, rowspan: null })],
    ['an attribute the schema does not declare', () => tableJson({ colspan: 1, rowspan: 1, notInSchema: 'x' })],
  ];
  const decoded = (update: Uint8Array) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, update);
    return TiptapTransformer.fromYdoc(doc, 'default');
  };

  it.each(inputs)('%s: fromYdoc(ydoc) equals fromYdoc(toYdoc(content))', (_name, input) => {
    const out = importPageFromJson(input(), {});
    expect(decoded(out.ydoc)).toEqual(TiptapTransformer.fromYdoc(TiptapTransformer.toYdoc(out.content, 'default', tiptapExtensions), 'default'));
  });

  it.each(inputs)('%s: toYdoc is given the returned content object itself, which nothing changes afterwards', (_name, input) => {
    const toYdoc = jest.spyOn(TiptapTransformer, 'toYdoc');
    try {
      const out = importPageFromJson(input(), {});
      expect(toYdoc).toHaveBeenCalledTimes(1);
      expect(toYdoc.mock.calls[0][0]).toBe(out.content);
      const snapshot = structuredClone(out.content);
      expect(jsonToText(out.content)).toBe(out.textContent);
      expect(out.content).toEqual(snapshot);
    } finally {
      toYdoc.mockRestore();
    }
  });
});
