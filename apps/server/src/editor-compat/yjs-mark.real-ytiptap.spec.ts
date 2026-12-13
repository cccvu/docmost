/**
 * #968, #1000: the server's inline-comment mark (`setYjsMark`) against the REAL `@tiptap/y-tiptap`, with nothing
 * mocked.
 *
 * Every other spec that reaches `setYjsMark` mocks it, but it calls y-tiptap's `initProseMirrorDoc` and
 * `relativePositionToAbsolutePosition` directly, so a y-tiptap bump can break comment creation with CI green. The
 * selection is made the way the editor makes it (`absolutePositionToRelativePosition` on the client's mapping, sent
 * as JSON), then resolved and marked by the server function.
 *
 * Pinned (#968): a mark on the first character (absolute position 1, the case y-tiptap 3.0.7–3.0.9's resolver
 * handles differently), a mid-paragraph mark, and a mark whose anchor a co-editor's insert has since shifted.
 *
 * Pinned (#1000): ProseMirror leaf nodes (block atoms such as image, inline atoms such as mention, and hardBreak)
 * occupy ONE position, so the server's position walk must count them as one, not as an open and a close tag. Named
 * cases put a leaf before, inside and at the edge of the selection, and an oracle sweep marks every `from < to` pair
 * of one mixed document and compares the commented text with ProseMirror's own `addMark` on the same document.
 *
 * Pinned (#1002): the installed y-tiptap version, whose failure message is the re-verify checklist for a bump.
 *
 * Pinned (wiki-v2 #1092): every named case's selection is the editor's own `getRelativeSelection` output, sent as
 * JSON, and passes the server's input checks before it is marked: the inline comment interceptor's 400 check
 * (`isAnchorHeadJSON`), `isRelativePositionJSON` on each end, and upstream's `yjsSelectionSchema`. Every position the
 * sweep marks passes `isRelativePositionJSON` too.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { getSchema } from '@tiptap/core';
import { Node as PMNode } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { Transform } from '@tiptap/pm/transform';
import {
  absolutePositionToRelativePosition,
  getRelativeSelection,
  initProseMirrorDoc,
  prosemirrorJSONToYDoc,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { tiptapExtensions } from '../collaboration/collaboration.util';
import { setYjsMark, YjsSelection } from '../collaboration/yjs.util';
import { yjsSelectionSchema } from '../core/comment/dto/create-comment.dto';
import {
  isAnchorHeadJSON,
  isRelativePositionJSON,
} from '../authz/collab-ingress/relative-position';

const schema = getSchema(tiptapExtensions);
const MARK = { commentId: 'c-1', resolved: false };

type Json = {
  type: string;
  attrs?: Record<string, unknown>;
  content?: Json[];
  text?: string;
};

const text = (t: string): Json => ({ type: 'text', text: t });
const p = (...content: (string | Json)[]): Json => ({
  type: 'paragraph',
  content: content.map((c) => (typeof c === 'string' ? text(c) : c)),
});
const mention = (label: string): Json => ({
  type: 'mention',
  attrs: {
    id: `m-${label}`,
    label,
    entityType: 'user',
    entityId: `u-${label}`,
  },
});
const hardBreak: Json = { type: 'hardBreak' };
const image: Json = { type: 'image', attrs: { src: '/files/a.png', alt: 'a' } };
const codeBlock = (code: string): Json => ({
  type: 'codeBlock',
  content: [text(code)],
});

/** A Y document of these blocks; a string is a one-text paragraph. */
const docOf = (...blocks: (string | Json)[]): Y.Doc =>
  prosemirrorJSONToYDoc(
    schema,
    {
      type: 'doc',
      content: blocks.map((b) => (typeof b === 'string' ? p(b) : b)),
    },
    'default',
  );

/** The relative position of an absolute one, as the editor sends it: from its own mapping, serialized as JSON. */
const relativeOf = (doc: Y.Doc) => {
  const fragment = doc.getXmlFragment('default');
  const { mapping } = initProseMirrorDoc(fragment, schema);
  return (pos: number) =>
    JSON.parse(
      JSON.stringify(
        absolutePositionToRelativePosition(pos, fragment, mapping),
      ),
    );
};

/**
 * The selection the editor sends for an inline comment (readonly-bubble-menu.tsx): y-tiptap's `getRelativeSelection`
 * on its binding and state, `anchor` and `head` serialized as JSON. Asserted to pass every server input check first.
 */
const selectionOf = (
  doc: Y.Doc,
  anchor: number,
  head: number,
): YjsSelection => {
  const fragment = doc.getXmlFragment('default');
  const { doc: pmDoc, mapping } = initProseMirrorDoc(fragment, schema);
  const state = EditorState.create({
    doc: pmDoc,
    selection: TextSelection.create(pmDoc, anchor, head),
  });
  // The two binding fields it reads (`type`, `mapping`); the rest of a ProsemirrorBinding needs a view.
  const binding = { type: fragment, mapping } as unknown as Parameters<
    typeof getRelativeSelection
  >[0];
  const relative = getRelativeSelection(binding, state);
  const sent = JSON.parse(
    JSON.stringify({ anchor: relative.anchor, head: relative.head }),
  );
  expect(isAnchorHeadJSON(sent)).toBe(true);
  expect(isRelativePositionJSON(sent.anchor)).toBe(true);
  expect(isRelativePositionJSON(sent.head)).toBe(true);
  expect(yjsSelectionSchema.safeParse(sent).success).toBe(true);
  return sent;
};

/** The absolute position of the first character of `needle`, found in the document's text nodes. */
const posOf = (doc: Y.Doc, needle: string): number => {
  let found = -1;
  initProseMirrorDoc(doc.getXmlFragment('default'), schema).doc.descendants(
    (n, pos) => {
      if (found < 0 && n.isText && n.text!.includes(needle))
        found = pos + n.text!.indexOf(needle);
      return found < 0;
    },
  );
  if (found < 0) throw new Error(`"${needle}" is not in the document`);
  return found;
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

/**
 * Which text carries the comment: one line per textblock, the commented characters wrapped in «», an inline leaf
 * shown as ◆ (mention) or ⏎ (hardBreak) and a block leaf as [name]. Only text counts: the server marks text alone,
 * so a mark ProseMirror puts on an inline atom is not shown.
 */
const commented = (root: PMNode): string[] => {
  const lines: string[] = [];
  root.descendants((n) => {
    if (n.isLeaf && n.isBlock) lines.push(`[${n.type.name}]`);
    if (!n.isTextblock) return true;
    let line = '';
    let open = false;
    n.forEach((child) => {
      const on =
        child.isText &&
        child.marks.some(
          (m) =>
            m.type.name === 'comment' && m.attrs.commentId === MARK.commentId,
        );
      if (on !== open) line += on ? '«' : '»';
      open = on;
      line += child.isText
        ? child.text
        : child.type.name === 'hardBreak'
          ? '⏎'
          : '◆';
    });
    lines.push(open ? `${line}»` : line);
    return false;
  });
  return lines;
};

const commentedY = (doc: Y.Doc) =>
  commented(
    yXmlFragmentToProseMirrorRootNode(doc.getXmlFragment('default'), schema),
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

/** Marks the text from the first character of `start` to the end of `end`. */
const markText = (doc: Y.Doc, start: string, end: string) =>
  mark(doc, selectionOf(doc, posOf(doc, start), posOf(doc, end) + end.length));

/** What a y-tiptap bump must re-check before this pin moves (wiki-v2 #968, #1002; UPSTREAM_MODIFICATIONS §290). */
const RE_VERIFY = [
  '@tiptap/y-tiptap changed: re-verify against the new dist before updating this pin.',
  "1. authz/collab-ingress/content-rules.ts mirrors y-tiptap's build path (`createNodeFromYElement`,",
  '   `createTextNodesFromYText`). Re-check its three known differences: it deletes a text node holding an',
  '   embed (refused first, `text-kind`), it skips `XmlHook` children (refused first, `content-kind`), and its',
  '   keep-invalid-content mode (`onInvalidContent`) stays off. Any new delete in the build path needs a rule.',
  "2. It writes no root other than 'default' (collab-roots.test.ts on the client goes red otherwise), and no",
  '   server-owned root uses its `__tiptap_position_migrations:` prefix.',
  '3. The awareness cursor it reads, and the inline comment `yjsSelection` the editor sends (`getRelativeSelection`),',
  '   are still RelativePosition JSON (authz/collab-ingress/relative-position.ts; `selectionOf` here asserts it).',
  '4. Re-run this spec: the comment mark on the real y-tiptap, and the oracle sweep.',
  'Keep y-tiptap off 3.0.7-3.0.12.',
].join('\n');

describe('the installed y-tiptap (#1002)', () => {
  it('is the y-tiptap version content-rules.ts mirrors', () => {
    // The package's `exports` hides ./package.json: walk up from its entry point.
    let dir = dirname(require.resolve('@tiptap/y-tiptap'));
    while (!existsSync(join(dir, 'package.json'))) dir = dirname(dir);
    const { name, version } = JSON.parse(
      readFileSync(join(dir, 'package.json'), 'utf8'),
    ) as { name: string; version: string };
    expect(name).toBe('@tiptap/y-tiptap');
    if (version !== '3.3.1')
      throw new Error(`${RE_VERIFY}\n(installed @tiptap/y-tiptap ${version})`);
  });
});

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

describe('setYjsMark counts a ProseMirror leaf node as one position (#1000)', () => {
  it('marks the selected text after a block atom (image)', () => {
    const doc = docOf('Before', image, 'Hello world');
    markText(doc, 'world', 'world');
    expect(commentedY(doc)).toEqual(['Before', '[image]', 'Hello «world»']);
  });

  it('marks the selected text after an inline atom (mention) in the same paragraph', () => {
    const doc = docOf(p('Hi ', mention('ann'), ' there world'));
    markText(doc, 'world', 'world');
    expect(commentedY(doc)).toEqual(['Hi ◆ there «world»']);
  });

  it('marks the text on both sides of an inline atom inside the selection, to its full extent', () => {
    const doc = docOf(p('Hello ', mention('ann'), ' world'));
    markText(doc, 'llo', ' wor');
    expect(commentedY(doc)).toEqual(['He«llo »◆« wor»ld']);
  });

  it('marks the same text for a backward selection (anchor after head) across an inline atom (#1002)', () => {
    const doc = docOf(p('Hello ', mention('ann'), ' world'));
    const from = posOf(doc, 'llo');
    const to = posOf(doc, ' wor') + ' wor'.length;
    mark(doc, selectionOf(doc, to, from));
    expect(commentedY(doc)).toEqual(['He«llo »◆« wor»ld']);
  });

  it('marks across a block atom inside a selection that spans two paragraphs', () => {
    const doc = docOf('First para', image, 'Second para');
    markText(doc, 'para', 'Second');
    expect(commentedY(doc)).toEqual([
      'First «para»',
      '[image]',
      '«Second» para',
    ]);
  });

  it('marks the selected text after a hardBreak', () => {
    const doc = docOf(p('line one', hardBreak, 'line two'));
    markText(doc, 'two', 'two');
    expect(commentedY(doc)).toEqual(['line one⏎line «two»']);
  });

  it('marks the text on both sides of a hardBreak inside the selection', () => {
    const doc = docOf(p('line one', hardBreak, 'next two'));
    markText(doc, 'one', 'next');
    expect(commentedY(doc)).toEqual(['line «one»⏎«next» two']);
  });

  it('stops at a selection that ends right after an inline atom', () => {
    const doc = docOf(p(mention('bob'), 'Say ', mention('ann'), ' now'));
    const from = posOf(doc, 'Say');
    mark(doc, selectionOf(doc, from, from + 'Say '.length + 1)); // "Say " and the mention after it
    expect(commentedY(doc)).toEqual(['◆«Say »◆ now']);
  });

  it('leaves a code block inside the selection unmarked', () => {
    const doc = docOf('Alpha', codeBlock('code()'), 'Omega');
    markText(doc, 'pha', 'Ome');
    expect(commentedY(doc)).toEqual(['Al«pha»', 'code()', '«Ome»ga']);
  });
});

describe('setYjsMark agrees with ProseMirror addMark on every selection of a mixed document (#1000)', () => {
  const blocks: Json[] = [
    { type: 'heading', attrs: { level: 2 }, content: [text('Title')] },
    p('Hi ', mention('ann'), ' there', hardBreak, 'next line'),
    image,
    p('Alpha beta'),
    codeBlock('code()'),
    {
      type: 'bulletList',
      content: [
        { type: 'listItem', content: [p('item one')] },
        {
          type: 'listItem',
          content: [p('two', hardBreak, mention('bob'), 'x')],
        },
      ],
    },
    { type: 'horizontalRule' },
    p('End'),
  ];

  // About 5.5 s for its 3,240 pairs; the explicit timeout holds if the body ever becomes async (#1002).
  it('marks the same characters as ProseMirror for every from < to', () => {
    const base = docOf(...blocks);
    const update = Y.encodeStateAsUpdate(base);
    const pmDoc = initProseMirrorDoc(
      base.getXmlFragment('default'),
      schema,
    ).doc;
    const leafTypes = new Set<string>();
    pmDoc.descendants((n) => {
      if (n.isLeaf && !n.isText) leafTypes.add(n.type.name);
    });
    // Anti-vacuity: the document really holds the leaves (block and inline) and the code block under test.
    expect([...leafTypes].sort()).toEqual([
      'hardBreak',
      'horizontalRule',
      'image',
      'mention',
    ]);
    expect(pmDoc.toJSON().content.map((b: Json) => b.type)).toContain(
      'codeBlock',
    );

    const rel = relativeOf(base); // Item ids are the same in every copy made from `update`.
    const relAt = Array.from({ length: pmDoc.content.size + 1 }, (_, pos) =>
      rel(pos),
    );
    // wiki-v2 #1092: every position the editor can name is one the server's input checks accept.
    expect(relAt.filter((r) => !isRelativePositionJSON(r))).toEqual([]);
    const comment = schema.marks.comment.create(MARK);

    let pairs = 0;
    const failures: {
      from: number;
      to: number;
      got: string[];
      want: string[];
    }[] = [];
    for (let from = 0; from <= pmDoc.content.size; from++) {
      for (let to = from + 1; to <= pmDoc.content.size; to++) {
        pairs++;
        const want = commented(
          new Transform(pmDoc).addMark(from, to, comment).doc,
        );
        const doc = new Y.Doc();
        Y.applyUpdate(doc, update);
        mark(doc, { anchor: relAt[from], head: relAt[to] });
        const got = commentedY(doc);
        if (JSON.stringify(got) !== JSON.stringify(want))
          failures.push({ from, to, got, want });
      }
    }

    const size = pmDoc.content.size;
    expect(pairs).toBe((size * (size + 1)) / 2);
    expect({
      pairs,
      failed: failures.length,
      first: failures.slice(0, 3),
    }).toEqual({
      pairs,
      failed: 0,
      first: [],
    });
  }, 30_000);
});
