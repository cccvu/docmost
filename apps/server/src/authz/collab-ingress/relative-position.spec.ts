import * as Y from 'yjs';
import { isAnchorHeadJSON, isCursorJSON, isRelativePositionJSON } from './relative-position';

/**
 * wiki-v2 #1002: the RelativePosition JSON shape a peer's awareness cursor and an inline comment's `yjsSelection` are
 * held to. The table is tied to the real Yjs: every accepted row resolves on a real document without adding a root,
 * and every refused row says what Yjs itself does with it.
 */
const json = (v: unknown) => JSON.parse(JSON.stringify(v));

/** default > paragraph > XmlText 'hello', as the editor's documents are built. */
function docWithText() {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment('default');
  const paragraph = new Y.XmlElement('paragraph');
  const text = new Y.XmlText('hello');
  paragraph.insert(0, [text]);
  fragment.insert(0, [paragraph]);
  return { doc, fragment, paragraph, text };
}

/** What Yjs does when it resolves `row` on `doc`: throws, adds a root, or neither. */
function yjsOutcome(row: unknown, doc: Y.Doc): 'throws' | 'adds-root' | 'resolves' {
  try {
    Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(row), doc);
  } catch {
    return 'throws';
  }
  return [...doc.share.keys()].some((k) => k !== 'default') ? 'adds-root' : 'resolves';
}

describe('#1002 isRelativePositionJSON', () => {
  const honest = (): Array<[string, unknown, Y.Doc]> => {
    const rows: Array<[string, unknown, Y.Doc]> = [];
    const add = (name: string, make: (d: ReturnType<typeof docWithText>) => unknown) => {
      const d = docWithText();
      rows.push([name, make(d), d.doc]);
    };
    add('mid-text', (d) => json(Y.createRelativePositionFromTypeIndex(d.text, 2)));
    add('mid-text, relativePositionToJSON (null keys absent)', (d) =>
      json(Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(d.text, 2))),
    );
    add('text end (item null)', (d) => json(Y.createRelativePositionFromTypeIndex(d.text, 5)));
    add('root end (type null, tname default)', (d) => json(Y.createRelativePositionFromTypeIndex(d.fragment, 1)));
    add('root start, assoc -1', (d) => json(Y.createRelativePositionFromTypeIndex(d.fragment, 0, -1)));
    add('an element as the type', (d) => json(new Y.RelativePosition(d.paragraph._item!.id, null, null)));
    add('type only (the comment interceptor fixture)', () => ({ type: { client: 1, clock: 2 } }));
    add('assoc null (Yjs reads it as 0)', (d) => ({
      ...json(Y.createRelativePositionFromTypeIndex(d.text, 2)),
      assoc: null,
    }));
    add('an unknown key is ignored', (d) => ({ ...json(Y.createRelativePositionFromTypeIndex(d.text, 2)), extra: 1 }));
    return rows;
  };

  it.each(honest())('accepts %s, and Yjs resolves it without adding a root', (_name, row, doc) => {
    expect(isRelativePositionJSON(row)).toBe(true);
    expect(yjsOutcome(row, doc)).toBe('resolves');
    expect([...doc.share.keys()]).toEqual(['default']);
  });

  const refused: Array<[string, unknown, 'throws' | 'adds-root' | 'resolves']> = [
    ['{}', {}, 'throws'],
    ['a number', 1, 'throws'],
    ['null', null, 'throws'],
    ['an array', [], 'throws'],
    ['every field null', { type: null, tname: null, item: null }, 'throws'],
    ['another root name', { tname: 'other' }, 'adds-root'],
    ['the __proto__ root name', { tname: '__proto__' }, 'adds-root'],
    ['an empty root name', { tname: '' }, 'adds-root'],
    [
      'another root name beside a type (Yjs reads tname first)',
      { type: { client: 1, clock: 2 }, tname: 'other', item: null, assoc: 0 },
      'adds-root',
    ],
    ['a negative item clock', { item: { client: 5, clock: -1 } }, 'throws'],
    ['a string item clock', { item: { client: 5, clock: 'x' } }, 'throws'],
    ['a type without a clock', { type: { client: 5 } }, 'throws'],
    ['an array as the type', { type: [], tname: null }, 'throws'],
    ['a fractional client', { type: { client: 1.5, clock: 0 } }, 'resolves'],
    ['a clock past the safe integers', { item: { client: 0, clock: 2 ** 53 } }, 'resolves'],
    ['a negative client', { item: { client: -1, clock: 0 } }, 'resolves'],
    ['a string assoc', { type: { client: 1, clock: 0 }, assoc: 'z' }, 'resolves'],
  ];

  it.each(refused)('refuses %s (%j; Yjs: %s)', (_name, row, yjs) => {
    expect(isRelativePositionJSON(row)).toBe(false);
    expect(yjsOutcome(row, docWithText().doc)).toBe(yjs);
  });
});

describe('#1002 isCursorJSON', () => {
  const { text } = docWithText();
  const rel = json(Y.createRelativePositionFromTypeIndex(text, 2));

  it.each([
    ['absent', undefined],
    ['null', null],
    ['an honest anchor and head', { anchor: rel, head: rel }],
  ])('accepts %s', (_name, cursor) => {
    expect(isCursorJSON(cursor)).toBe(true);
  });

  it.each([
    ['numbers as anchor and head', { anchor: 1, head: 1 }],
    ['{}', {}],
    ['true', true],
    ['a number', 7],
    ['an array', [rel, rel]],
    ['no head', { anchor: rel }],
    ['a head naming another root', { anchor: rel, head: { ...rel, item: null, tname: 'other' } }],
  ])('refuses %s', (_name, cursor) => {
    expect(isCursorJSON(cursor)).toBe(false);
  });
});

// wiki-v2 #1092: the one anchor/head check shared by the guard's cursor and the inline comment's `yjsSelection`.
describe('isAnchorHeadJSON', () => {
  const { text } = docWithText();
  const rel = json(Y.createRelativePositionFromTypeIndex(text, 2));

  it('accepts an honest anchor and head, ignoring unknown keys (the editor also sends `type` and `absAnchor`)', () => {
    expect(isAnchorHeadJSON({ anchor: rel, head: rel })).toBe(true);
    expect(isAnchorHeadJSON({ type: 'text', anchor: rel, head: rel, absAnchor: 3, absHead: 3 })).toBe(true);
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['an array', [rel, rel]],
    ['no anchor', { head: rel }],
    ['a head naming another root', { anchor: rel, head: { ...rel, item: null, tname: 'other' } }],
  ])('refuses %s (unlike a cursor, a selection is never optional here)', (_name, v) => {
    expect(isAnchorHeadJSON(v)).toBe(false);
  });
});
