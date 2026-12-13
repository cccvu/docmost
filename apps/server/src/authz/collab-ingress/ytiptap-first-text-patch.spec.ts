import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import * as Y from 'yjs';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { serverSchema } from '../page-write/prelim-content';
import { checkElement } from './content-rules';
import { planLegacyRepair, repairLegacyValues } from './legacy-repair';
import { renderLikeABrowser } from './collab-ingress.testkit';

/**
 * #1017 (ADR 0057 residual 9): `patches/@tiptap__y-tiptap@3.3.1.patch`. Two editors typing the first text of one empty
 * textblock each create a Y.XmlText, and stock y-tiptap 3.3.1 then MOVES text between the siblings (a render merge and a
 * write path that copies a run into its first container and deletes the rest): a peer's unseen insert dies with a
 * deleted container, two movers save it twice. The patch (base: tiptap PR #8823, head 7ad1fb38) reconciles a textblock
 * in place, never deleting a text container and never copying text between containers:
 *   P1  `mergeNextYText` is a no-op (no merge at render);
 *   P5  `createTypeFromElementNode` gives a new empty textblock one empty Y.XmlText;
 *   P2–P4 the `[ccc #1017]` region (cccUpdateTextblock and helpers), called first from `updateYFragment`: one diff over
 *       the textblock's flat content, never ending between a surrogate pair's halves; deletes only characters and inline
 *       elements; inserts into the container that holds the position (the left one at a boundary); inline elements go
 *       between containers, the text around them joining the containers they touch; each container gets the marks of
 *       the text it holds (#8823's applyRunMarks);
 *   P6  a textblock equals its node by flat content, however many containers hold it (`equalYTypePNode`,
 *       `computeChildEqualityFactor`, and `reconcileUnanchoredChildren`'s pairing), so an Enter never updates it into the
 *       new paragraph and copies its text into another.
 * The behaviour is pinned by the SPA suite (apps/client/src/features/editor-ux/first-text-convergence.test.ts, and the
 * #999 harness table-convergence.test.ts). This spec pins the bytes every consumer loads, and that the server's ingress
 * rules accept the shapes the patched editors now leave (sibling, empty and seeded containers).
 */

const PINNED_VERSION = '3.3.1';
const MARKER = '[ccc #1017]';
/**
 * Markers per dist file: P1, P5, the region header, cccInsertSlots (P4), cccEqualTextblock (P6), cccUpdateTextblock, the
 * call in updateYFragment, and P6 in equalYTypePNode, computeChildEqualityFactor and reconcileUnanchoredChildren.
 */
const MARKERS_PER_FILE = 10;
/** The patched functions outside the region, each pinned by its sha256. */
const PATCHED_DECLS = ['mergeNextYText', 'createTypeFromElementNode', 'equalYTypePNode', 'reconcileUnanchoredChildren', 'computeChildEqualityFactor', 'updateYFragment'] as const;
/** sha256 of each patched function (and of the whole region) in each dist file; ESM and CJS differ (`Y.` vs `yjs.`). */
const PINS: Record<'index.js' | 'index.cjs', Record<string, string>> = {
  'index.js': {
    mergeNextYText: 'd13953bdf5897afa7e00baddf532c15d6111249b8db05903f8fe1b5ed3115b1f',
    createTypeFromElementNode: '01279bf7f40c34ac6bbda055e5b44f9b6483af9429741e9d2dcf2c215e6d79ec',
    equalYTypePNode: 'f107797a27e7761f8469eb45598e87c7ae8d96f4a904e7a3631dc904e1006be5',
    reconcileUnanchoredChildren: '14d43bc6ced4d7285f392d1cb3facf3787a98c049f9b111c7a9bd81935e71d7b',
    computeChildEqualityFactor: '05664121a08150c89948596ebad574f48424a4c1272981221decd85c01b0e539',
    updateYFragment: 'ef3bead340bb62bfdc439603b4abf8020d22d4d5da94b6df49e3060761d7c673',
    region: 'aca54b838a73d28cb098961df1de047cc5a5591493d5cfa88a18fa1520c2f990',
  },
  'index.cjs': {
    mergeNextYText: 'd13953bdf5897afa7e00baddf532c15d6111249b8db05903f8fe1b5ed3115b1f',
    createTypeFromElementNode: '9b4e049982c4852a6749e710ad3e1096530ad23b05a79aeed46247bd2be83b69',
    equalYTypePNode: '10f7cb42c26bddd863b590c8f5e112689596e324b93056acbc9c28a0fb370432',
    reconcileUnanchoredChildren: 'ee472a76b3459a1a5bf65fdc2c1564b3640141e8dbc6741025d5968f689e75e2',
    computeChildEqualityFactor: 'e433ed6dba8262a3816a286b4cface24b4a0544cfd537387adefb7ede97a33e6',
    updateYFragment: 'a8ed622a1199d0a1341fd8bb4470f3ae664562a518772313901df641d0323e19',
    region: '4cb2633ec10c5508bad5b2c3427378d2b44cd922f4654b21412c0e0b79964318',
  },
};
const RE_VALIDATE =
  '@tiptap/y-tiptap patched code changed: re-validate the #1017 patch (the first-text matrix, both fuzzes and the #999 ' +
  'harness on the SPA; tiptap PR #8823 and its follow-ups upstream) before updating these pins';

const SERVER_DIR = resolve(__dirname, '../../..');
const CLIENT_DIR = resolve(SERVER_DIR, '../client');
/** Packages that load y-tiptap at runtime (the SPA's collaboration extensions) and the apps themselves. */
const CONSUMERS = ['@tiptap/extension-collaboration', '@tiptap/extension-collaboration-caret'];

function packageDir(file: string, name: string): string {
  let dir = dirname(realpathSync(file));
  while (dir !== dirname(dir)) {
    try {
      if (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name === name) return dir;
    } catch {
      // no package.json here
    }
    dir = dirname(dir);
  }
  throw new Error(`${file} is not inside ${name}`);
}
const fromApp = (app: string) => createRequire(join(app, 'package.json'));
const YT = '@tiptap/y-tiptap';
const YT_DIR = packageDir(fromApp(SERVER_DIR).resolve(YT), YT);
const dist = (name: 'index.js' | 'index.cjs') => readFileSync(join(YT_DIR, 'dist', name), 'utf8');
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** A top-level `const <name> = ` declaration: one line, or through the first `\n};\n` when its line opens a block. */
function declOf(src: string, name: string): string {
  const start = src.indexOf(`\nconst ${name} = `);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(src.indexOf(`\nconst ${name} = `, start + 1)).toBe(-1);
  const lineEnd = src.indexOf('\n', start + 1);
  if (!src.slice(start + 1, lineEnd).endsWith('{')) return src.slice(start + 1, lineEnd + 1);
  const end = src.indexOf('\n};\n', start);
  return src.slice(start + 1, end + 3);
}
/** The `[ccc #1017]` region, from its header through its `//#endregion`. */
function regionOf(src: string): string {
  const start = src.indexOf(`//#region ${MARKER}`);
  expect(start).toBeGreaterThanOrEqual(0);
  return src.slice(start, src.indexOf('//#endregion', start) + '//#endregion'.length);
}
const pinsOf = (src: string): Record<string, string> => ({
  ...Object.fromEntries(PATCHED_DECLS.map((name) => [name, sha256(declOf(src, name))])),
  region: sha256(regionOf(src)),
});
/** The CJS build's spelling of the ESM build's imports (`yjs.X` for `Y.X`, `lib0_math.min` for `math.min`, `simpleDiff`). */
const cjsAsEsm = (text: string) =>
  text
    .replace(/\byjs\./g, 'Y.')
    .replace(/\(0, lib0_diff\.simpleDiff\)/g, 'simpleDiff')
    .replace(/\blib0_([a-z]+)\./g, '$1.');

/** A page whose second block is a paragraph built directly on Yjs (`children` = what its element holds). */
function page(children: () => Array<Y.XmlText | Y.XmlElement>, fill?: (el: Y.XmlElement) => void): Y.Doc {
  const doc = new Y.Doc();
  const f = doc.getXmlFragment('default');
  const base = new Y.XmlElement('paragraph');
  const t = new Y.XmlText();
  base.insert(0, [t]);
  const p = new Y.XmlElement('paragraph');
  f.insert(0, [base, p]);
  t.insert(0, 'Base');
  p.insert(0, children());
  fill?.(p);
  return doc;
}
const text = (s = '') => {
  const t = new Y.XmlText();
  if (s) t.insert(0, s);
  return t;
};
const br = () => new Y.XmlElement('hardBreak');

/** The shapes a patched editor leaves in a textblock. */
const SHAPES: Record<string, () => Y.Doc> = {
  'no container (legacy)': () => page(() => []),
  'one empty container (seeded, P5)': () => page(() => [text()]),
  'sibling containers with text': () => page(() => [text('foo'), text('bar')]),
  'sibling containers, one empty': () => page(() => [text('foo'), text()]),
  'two empty containers (emptied, P3)': () => page(() => [text(), text()]),
  'break before an empty container (P4)': () => page(() => [br(), text()]),
  'text, break, two containers': () => page(() => [text('ab'), br(), text('c'), text('d')]),
  'marked siblings': () =>
    page(
      () => [text('hel'), text('world')],
      (p) => {
        (p.get(0) as Y.XmlText).format(1, 2, { bold: {} });
        (p.get(1) as Y.XmlText).format(0, 2, { bold: {}, italic: {} });
      },
    ),
};

describe('#1017 y-tiptap first-text patch', () => {
  it('the server, the SPA and its collaboration extensions load the one patched y-tiptap 3.3.1', () => {
    const copies = new Map<string, string[]>();
    const note = (dir: string, who: string) => copies.set(dir, [...(copies.get(dir) ?? []), who]);
    for (const [app, dir] of [
      ['server', SERVER_DIR],
      ['client', CLIENT_DIR],
    ]) {
      const req = fromApp(dir);
      note(packageDir(req.resolve(YT), YT), `${app}: ${YT}`);
      if (app === 'client') for (const c of CONSUMERS) note(packageDir(createRequire(req.resolve(c)).resolve(YT), YT), `${app}: ${c}`);
    }
    note(packageDir(require.resolve(YT), YT), `jest: ${YT}`);
    if (copies.size !== 1) {
      const report = [...copies].map(([dir, who]) => `${dir}\n  <- ${who.join(', ')}`).join('\n');
      throw new Error(`#1017: more than one @tiptap/y-tiptap copy resolves; the patched one must be the only one:\n${report}`);
    }
    expect(JSON.parse(readFileSync(join(YT_DIR, 'package.json'), 'utf8')).version).toBe(PINNED_VERSION);
    // Both runtime files (ESM for the SPA build and Vitest, CJS for require) carry every hunk.
    const pkg = JSON.parse(readFileSync(join(YT_DIR, 'package.json'), 'utf8'));
    expect([pkg.module, pkg.main, pkg.exports['.'].import, pkg.exports['.'].require]).toEqual(['dist/index.js', 'dist/index.cjs', './dist/index.js', './dist/index.cjs']);
    for (const name of ['index.js', 'index.cjs'] as const) {
      expect({ [name]: dist(name).split(MARKER).length - 1 }).toEqual({ [name]: MARKERS_PER_FILE });
    }
  });

  it('the CJS build carries the same patched code as the ESM build (only the import spelling differs)', () => {
    const [esm, cjs] = [dist('index.js'), dist('index.cjs')];
    expect(cjsAsEsm(regionOf(cjs))).toBe(regionOf(esm));
    for (const name of PATCHED_DECLS) expect({ name, code: cjsAsEsm(declOf(cjs, name)) }).toEqual({ name, code: declOf(esm, name) });
  });

  it('pins the patched functions and the region in both dist files', () => {
    for (const name of ['index.js', 'index.cjs'] as const) {
      const got = pinsOf(dist(name));
      if (JSON.stringify(got) !== JSON.stringify(PINS[name])) throw new Error(`${RE_VALIDATE}\n${name}: ${JSON.stringify(got, null, 2)}`);
    }
  });

  it('P1 and P5 are live in the loaded copy: no merge function body, and a new empty paragraph holds one empty Y.XmlText', () => {
    expect(declOf(dist('index.cjs'), 'mergeNextYText')).toBe('const mergeNextYText = (_text) => {};\n');
    const doc = prosemirrorJSONToYDoc(serverSchema(), { type: 'doc', content: [{ type: 'paragraph' }, { type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] }, 'default');
    const [empty, full] = doc.getXmlFragment('default').toArray() as Y.XmlElement[];
    expect(empty.toArray().map((c) => [c.constructor.name, c.toString()])).toEqual([['YXmlText', '']]);
    expect(full.toArray().map((c) => [c.constructor.name, c.toString()])).toEqual([['YXmlText', 'x']]);
  });

  for (const [name, make] of Object.entries(SHAPES)) {
    // `renderLikeABrowser` loads this (patched) copy: a tab still on an older bundle merges and deletes its own sibling
    // containers on render (ADR 0036, the #1017 amendment's mixed-bundle residual). It renders with a fresh client id, and
    // stock `mergeNextYText` merges only siblings its own client wrote, so this half cannot see a P1 revert: the
    // `mergeNextYText` pin and P1 check above, and the SPA matrix (S3a, S3b, the fuzzes), catch one.
    it(`the ingress accepts it, legacy repair leaves it, a patched browser renders it without a delete: ${name}`, () => {
      const doc = make();
      const p = doc.getXmlFragment('default').get(1) as Y.XmlElement;
      expect(checkElement(p)).toEqual({ ok: true });
      expect(checkElement(doc.getXmlFragment('default'))).toEqual({ ok: true });
      const plan = planLegacyRepair(doc);
      expect([plan.attrs.length, plan.marks.length, plan.spills.length]).toEqual([0, 0, 0]);
      const before = Y.encodeStateAsUpdate(doc);
      expect(repairLegacyValues(doc)).toEqual({ attrs: 0, marks: 0, spills: 0, skipped: 0, rules: {} });
      expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
      const render = renderLikeABrowser(doc);
      expect([render.deleted, render.threw]).toEqual([false, false]);
    });
  }
});
