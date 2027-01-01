/**
 * CCC #1603, #1624 — the stand-ins the mark rules write for "what sits next to this delimiter", each pinned to what the
 * boundary checks and the one-sided test do with it. A change to a delimiter class that re-classifies a stand-in reds
 * here. Fork-owned; the rules are editor-ext `ccc/markdown/mark-edge-breaks.ts`.
 */
import {
  NEIGHBOUR,
  boundaryAfter,
  boundaryBefore,
  oneSided,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/mark-edge-breaks';

type Category = keyof typeof NEIGHBOUR;

describe('the neighbour stand-ins (CCC #1603, #1624)', () => {
  it('names every stand-in', () => {
    expect(NEIGHBOUR).toEqual({
      space: ' ',
      tagAfter: '<',
      tagBefore: '>',
      escaped: '\\',
      formula: '$',
      strike: '~',
      star: '*',
      joined: 'joined',
    });
  });

  // Whether a `<!---->` boundary is written: before an opener with `(` first inside, after a closer with `.` (or `a`)
  // last inside.
  it.each<[Category, boolean, boolean, boolean, boolean, boolean]>([
    // category,  before *(, after .*, after a**, after .~~, after a==
    ['space', false, false, false, false, false],
    ['tagAfter', false, false, false, false, false],
    ['tagBefore', false, false, false, false, false],
    ['escaped', false, false, false, false, false],
    ['formula', false, false, false, false, false],
    // The `*` closer reads past `~~` to the struck text, taken as a letter; `~` before `~~` would make a run of 3.
    ['strike', false, true, false, true, false],
    // Passed only after a `*` closer (never before an opener): a sibling `*` run would join it.
    ['star', true, true, true, false, false],
  ])('%s at a delimiter', (category, beforeStar, afterStar, afterStrong, afterStrike, afterHighlight) => {
    const c = NEIGHBOUR[category];
    expect([
      boundaryBefore('*', c, '('),
      boundaryAfter('*', '.', c),
      boundaryAfter('**', 'a', c),
      boundaryAfter('~~', '.', c),
      boundaryAfter('==', 'a', c),
    ]).toEqual([beforeStar, afterStar, afterStrong, afterStrike, afterHighlight]);
  });

  // Whether a nested `*` run beside this neighbour can only open (or only close), with `b` or `(` inside.
  it.each<[Category, boolean, boolean]>([
    ['space', true, true],
    ['tagAfter', true, false],
    ['tagBefore', true, false],
    ['escaped', true, false],
    ['formula', true, false],
    // A letter to the `*` rules: the nested-run walk never passes it (a sibling strike is an unknown neighbour there).
    ['strike', false, false],
    // Never passed to the nested-run walk.
    ['star', true, false],
    ['joined', true, true],
  ])('%s beside a nested run', (category, letterInside, punctuationInside) => {
    const c = NEIGHBOUR[category];
    expect([oneSided(c, 'b'), oneSided(c, '(')]).toEqual([letterInside, punctuationInside]);
  });

  it('an unknown neighbour is never one-sided', () => {
    expect([oneSided(null, 'b'), oneSided(null, '(')]).toEqual([false, false]);
  });
});
