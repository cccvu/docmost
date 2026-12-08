import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import * as tables from '@tiptap/pm/tables';

/**
 * #1020 (#999, ADR 0036 amendment): the table sequencing code leans on prosemirror-tables internals that no semver
 * promise covers. packages/editor-ext `ccc/table/table-sequencing.ts` imports the internal `__pastedCells` and keeps a
 * copy of the unexported `changedDescendants`; `ccc/table/y-table-pad.ts` `planFromMap` re-implements `fixTable`'s
 * arithmetic (and `narrowedColspan` is its `removeColSpan`). This spec pins the version every consumer loads and the
 * text of those functions, so a bump fails here until the copies are re-checked against the new source.
 */

const PINNED_VERSION = '1.8.5';
/**
 * sha256 of each function's text in dist/index.cjs and dist/index.js (from `function <name>(` to its closing `}`),
 * with the cjs build's module prefixes (`prosemirror_model.`) removed so both files give one value.
 */
const PINNED_SHA256: Record<string, string> = {
  fixTable: 'fb9f6df915be613ecbc25535f879ab27a04d5b059daac08af3e6c6f043c843aa',
  removeColSpan: 'd8361372e7ad5dbaaca4097fd14d59b5bacebc93f457d8b87ff9f6e755ad64f2',
  changedDescendants: '95bbde4cb3877ad9b35b8225491c974fa55c7fe826e75c42ad2a1fc1ebbb972a',
  pastedCells: '46c756a8fcfd80793dd79e31661feceeea9e58c560e849575ac1e70ea9e2aec3',
};
const RE_VALIDATE =
  'prosemirror-tables changed: re-check packages/editor-ext ccc/table/table-sequencing.ts (`__pastedCells`, the ' +
  '`changedDescendants` copy) and ccc/table/y-table-pad.ts (`planFromMap` against `fixTable`, `narrowedColspan` ' +
  'against `removeColSpan`), run their specs, then update this pin';

const SERVER_DIR = resolve(__dirname, '../../..');
const CLIENT_DIR = resolve(SERVER_DIR, '../client');
const EDITOR_EXT_DIR = resolve(SERVER_DIR, '../../packages/editor-ext');

/** The prosemirror-tables package dir an app loads (through `@tiptap/pm/tables`, as its code imports it). */
function tablesDirOf(app: string): string {
  const pmTables = createRequire(join(app, 'package.json')).resolve('@tiptap/pm/tables');
  let dir = dirname(realpathSync(createRequire(pmTables).resolve('prosemirror-tables')));
  for (let i = 0; i < 4; i++) {
    try {
      if (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name === 'prosemirror-tables') return dir;
    } catch {
      // no package.json here
    }
    dir = dirname(dir);
  }
  throw new Error(`no prosemirror-tables package above ${pmTables}`);
}

/** `function <name>(` through its first top-level `}` line, module prefixes removed. */
function functionText(src: string, name: string): string {
  const head = `\nfunction ${name}(`;
  const start = src.indexOf(head);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(src.indexOf(head, start + 1)).toBe(-1);
  const end = src.indexOf('\n}\n', start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start + 1, end + 2).replace(/\bprosemirror_[a-z]+\./g, '');
}
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('#1020 prosemirror-tables pin (the table sequencing copies its internals)', () => {
  const dir = tablesDirOf(SERVER_DIR);

  it(`the server, the SPA and editor-ext load one prosemirror-tables, version ${PINNED_VERSION}`, () => {
    expect(tablesDirOf(CLIENT_DIR)).toBe(dir);
    expect(tablesDirOf(EDITOR_EXT_DIR)).toBe(dir);
    const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
    if (version !== PINNED_VERSION) throw new Error(`${RE_VALIDATE}\n${JSON.stringify({ version })}`);
  });

  it('fixTable, removeColSpan, changedDescendants and pastedCells are the reviewed text in both dist files', () => {
    for (const file of ['index.cjs', 'index.js']) {
      const src = readFileSync(join(dir, 'dist', file), 'utf8');
      const found = Object.fromEntries(Object.keys(PINNED_SHA256).map((name) => [name, sha256(functionText(src, name))]));
      if (JSON.stringify(found) !== JSON.stringify(PINNED_SHA256)) throw new Error(`${RE_VALIDATE}\n${JSON.stringify({ file, found })}`);
    }
  });

  it('the internal `__pastedCells` export is still there (table-sequencing.ts calls it)', () => {
    expect(typeof tables.__pastedCells).toBe('function');
    expect(typeof tables.removeColSpan).toBe('function');
  });
});
