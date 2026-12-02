/**
 * #968: the server's inline-comment mark (`setYjsMark`) against the REAL `@tiptap/y-tiptap`, with nothing mocked.
 *
 * Every other spec that reaches `setYjsMark` mocks it, but it calls y-tiptap's `initProseMirrorDoc` and
 * `relativePositionToAbsolutePosition` directly, so a y-tiptap bump can break comment creation with CI green. The
 * selection is made the way the editor makes it (`absolutePositionToRelativePosition` on the client's mapping, sent
 * as JSON), then resolved and marked by the server function.
 *
 * Pinned: a mark on the first character (absolute position 1, the case y-tiptap 3.0.7–3.0.9's resolver handles
 * differently), a mid-paragraph mark, and a mark whose anchor a co-editor's insert has since shifted. Atom nodes
 * before the selection are left out: that offset is the pre-existing issue 1000.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import { getSchema } from '@tiptap/core';
import {
  absolutePositionToRelativePosition,
  initProseMirrorDoc,
  prosemirrorJSONToYDoc,
} from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { tiptapExtensions } from '../collaboration/collaboration.util';
import { setYjsMark, YjsSelection } from '../collaboration/yjs.util';

const schema = getSchema(tiptapExtensions);
const MARK = { commentId: 'c-1', resolved: false };

/** One paragraph per string. */
const docOf = (...paras: string[]): Y.Doc =>
  prosemirrorJSONToYDoc(
    schema,
    {
      type: 'doc',
      content: paras.map((text) => ({
        type: 'paragraph',
        content: [{ type: 'text', text }],
      })),
    },
    'default',
  );

/** The selection as the editor sends it: relative positions from its own mapping, serialized as JSON. */
const selectionOf = (doc: Y.Doc, from: number, to: number): YjsSelection => {
  const fragment = doc.getXmlFragment('default');
  const { mapping } = initProseMirrorDoc(fragment, schema);
  const rel = (pos: number) =>
    JSON.parse(
      JSON.stringify(
        absolutePositionToRelativePosition(pos, fragment, mapping),
      ),
    );
  return { anchor: rel(from), head: rel(to) };
};

/** Each paragraph's text runs, with the comment id where the mark landed. */
const runs = (doc: Y.Doc) =>
  doc
    .getXmlFragment('default')
    .toArray()
    .map((el) =>
      (el as Y.XmlElement)
        .toArray()
        .flatMap((t) => (t as Y.XmlText).toDelta())
        .map(
          (d: {
            insert: string;
            attributes?: { comment?: { commentId: string } };
          }) => [d.insert, d.attributes?.comment?.commentId ?? null],
        ),
    );

const mark = (doc: Y.Doc, selection: YjsSelection) =>
  // Hocuspocus's `Document` is a `Y.Doc`; `setYjsMark` uses it only as one.
  setYjsMark(
    doc as never,
    doc.getXmlFragment('default'),
    selection,
    'comment',
    MARK,
  );

describe('setYjsMark on the real y-tiptap (#968)', () => {
  it('marks a selection that starts on the first character (absolute position 1)', () => {
    const doc = docOf('Hello world');
    mark(doc, selectionOf(doc, 1, 6));
    expect(runs(doc)).toEqual([
      [
        ['Hello', 'c-1'],
        [' world', null],
      ],
    ]);
  });

  it('marks a selection in the middle of a later paragraph', () => {
    const doc = docOf('First', 'Hello world');
    // doc: <p>First</p> is 0..7; the second paragraph's text starts at 8, so "world" is 14..19.
    mark(doc, selectionOf(doc, 14, 19));
    expect(runs(doc)).toEqual([
      [['First', null]],
      [
        ['Hello ', null],
        ['world', 'c-1'],
      ],
    ]);
  });

  it('follows the anchored text when a co-editor inserts before it', () => {
    const doc = docOf('Hello world');
    const selection = selectionOf(doc, 7, 12); // "world"

    // A co-editor inserts at the start of the paragraph; the update reaches the server's document by sync.
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    (
      (peer.getXmlFragment('default').get(0) as Y.XmlElement).get(
        0,
      ) as Y.XmlText
    ).insert(0, 'Big ');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));

    mark(doc, selection);
    expect(runs(doc)).toEqual([
      [
        ['Big Hello ', null],
        ['world', 'c-1'],
      ],
    ]);
  });
});
