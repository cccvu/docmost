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
