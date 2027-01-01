/**
 * Emphasis, strikethrough and refused tables stay linear, with stock marked's tokens. Fork-owned; the bound is
 * editor-ext `ccc/markdown/emphasis-bounds.ts`. Refused tables are linear in stock marked, and pinned here through the
 * `table` override in `ccc/markdown/block-starts.ts`, which leaves every table here to marked.
 *
 * Stock marked runs its closer regex from every `*`, `_` or `~` opener up to the last delimiter that could close it,
 * so text with many openers and no match for them is quadratic. It refuses a table by its header and delimiter row
 * before reading its rows. Pinned:
 *  - the closer regexes' first branch, which the bound reads by hand, is the installed marked's;
 *  - seeded sweeps: token trees are stock's and a refused opener is one stock refuses too (the `table` override refuses
 *    none here), with controls that the sweeps reach refusals and stock's closers; rows pin a run the first branch
 *    hides. Stock here has the same tokenizer overrides, inert: any override (and production's inline extensions)
 *    turns off marked's fast paths for unmatched delimiters, whose tokens differ from its general path's in rare cases;
 *  - stock's closer and table regex work plus the bound's own reads stay a constant per input character at n and 4n
 *    on the production import path, while stock alone grows with n; a refused table's rows are never read;
 *  - the run tables nested emphasis holds at once stay a constant per input character at n and 4n, while one table
 *    per nested call would grow with n;
 *  - the opener regex reads a delimiter run once per inline call, not once per delimiter in it.
 * Its own file, so its large inputs add to no other spec file's worker heap.
 */
import { createRequire } from 'node:module';
import { markdownToHtml } from '@docmost/editor-ext';
import { blockStartBounds } from '@docmost/editor-ext/dist/lib/ccc/markdown/block-starts';
import {
  MARKED_DECIDES_FIRST,
  emphasisPeakCells,
  emphasisReadChars,
  emphasisRefusals,
  resetEmphasisPeakCells,
} from '@docmost/editor-ext/dist/lib/ccc/markdown/emphasis-bounds';
import { lexWithCallKeys } from '@docmost/editor-ext/dist/lib/ccc/markdown/lexer-calls';

const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
const { Lexer, Marked, Tokenizer } = fromEditorExt('marked');
const INLINE = Lexer.rules.inline.breaks;
const TABLE: RegExp = Lexer.rules.block.gfm.table;

const md = (markdown: string): string => markdownToHtml(markdown) as string;
const stock = new Marked({ breaks: true });
/** Stock marked with the bounds' tokenizers present but always deferring: marked's general path, as in production. */
const inert = new Marked({ breaks: true }, { tokenizer: { emStrong: () => false, del: () => false, table: () => false } });
const bounded = new Marked({ breaks: true }, blockStartBounds);

function* inputs(seed: number, count: number, pieces: string[], maxPieces: number) {
  let s = seed;
  const next = () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  for (let n = 0; n < count; n++) {
    let text = '';
    const len = 1 + Math.floor(next() * maxPieces);
    for (let k = 0; k < len; k++) text += pieces[Math.floor(next() * pieces.length)];
    yield text;
  }
}

/** Delimiters, flanking characters, and what marked masks before the closer scan: code spans, links, tags, escapes. */
const INLINE_PIECES = ['*', '*', '**', '***', '_', '_', '__', '___', '~', '~', '~~', '~~~', 'a', 'b', 'x_y', '1', ' ',
  ' ', '\n', '\t', '\u00a0', '.', ',', '!', '(', ')', '"', '-', '=', '`', '``', '`c*`', '`_`', '[x](y)', '[*](_)', '[r]',
  '[x]', '<b>', '</b>', '<', '\\', '\\*', '\\_', '\\~', 'é', '\u{1d11e}', '\\\u{1d11e}', '\u{1f600}', '|'];
const withDefinition = (t: string, i: number) => (i % 7 === 0 ? `[r]: /u\n\n${t}` : t);
/** Openers marked closes, so that the text after them in the same paragraph is decided by the bound. */
const PRIMED = '*p* '.repeat(MARKED_DECIDES_FIRST);

describe('the closer regexes\' first branch is the installed marked\'s', () => {
  it.each([
    ['emphasis `*`', 'emStrongRDelimAst', String.raw`^[^_*]*?__[^_*]*?\*[^_*]*?(?=__)|[^*]+(?=[^*])|`],
    ['emphasis `_`', 'emStrongRDelimUnd', String.raw`^[^_*]*?\*\*[^_*]*?_[^_*]*?(?=\*\*)|[^_]+(?=[^_])|`],
    ['strikethrough', 'delRDelim', String.raw`^[^~]+(?=[^~])|`],
  ])('%s', (_, rule, start) => {
    expect(INLINE[rule].source.startsWith(start)).toBe(true);
  });
});

/** Per call: the bound's answer and stock's, on the same arguments. */
function checkedInstance() {
  const tally = { refused: 0, unsound: 0, closed: 0, tableRefused: 0, tableUnsound: 0 };
  const instance = new Marked({ breaks: true }, blockStartBounds);
  const bound = blockStartBounds.tokenizer as Record<string, (...a: unknown[]) => unknown>;
  const both = (name: string) =>
    function (this: unknown, ...args: unknown[]) {
      const mine = bound[name].apply(this, args);
      const real = Tokenizer.prototype[name].apply(this, args);
      if (mine === undefined) {
        if (name === 'table') tally.tableRefused++;
        else tally.refused++;
        if (real !== undefined) {
          if (name === 'table') tally.tableUnsound++;
          else tally.unsound++;
        }
      } else if (name !== 'table' && real !== undefined) {
        tally.closed++;
      }
      return real;
    };
  instance.use({ tokenizer: { emStrong: both('emStrong'), del: both('del'), table: both('table') } });
  // With and without call frames: `marked.lexer()` skips the `provideLexer` hook.
  const lex = (t: string) => {
    instance.lexer(t);
    lexWithCallKeys(t, instance.defaults);
  };
  return { lex, tally };
}
/** Tokens with and without call frames, which must both be stock's. */
const lexBoth = (t: string) => JSON.stringify([bounded.lexer(t), lexWithCallKeys(t, bounded.defaults)]);
const lexStock = (t: string) => JSON.stringify([inert.lexer(t), inert.lexer(t)]);

describe('a seeded sweep against stock marked', () => {
  const short = [...inputs(41, 20_000, INLINE_PIECES, 24)].map(withDefinition);
  const long = [...inputs(43, 1_000, INLINE_PIECES, 400)].map(withDefinition);
  // The first openers of each paragraph are marked's: primed texts put the swept ones past them.
  const primed = (texts: string[]) => texts.map((t) => t.replace(/^(\[r\]: \/u\n\n)?/, `$1${PRIMED}`));

  it.each([
    ['20,000 short texts', short],
    ['1,000 long texts', long],
  ])('%s: tokens are stock\'s, and every refusal is one stock makes', (_, unprimed) => {
    const texts = [...unprimed, ...primed(unprimed)];
    const off = texts.filter((t) => lexBoth(t) !== lexStock(t));
    expect(off.slice(0, 5)).toEqual([]);
    const { lex, tally } = checkedInstance();
    for (const t of texts) lex(t);
    expect(tally.unsound).toBe(0);
    // Controls: the sweep reaches refusals and openers stock closes.
    expect(tally.refused).toBeGreaterThan(texts.length / 4);
    expect(tally.closed).toBeGreaterThan(texts.length / 20);
  });

  it('a run hidden by the closer regex\'s first branch is skipped, as in marked', () => {
    // `*` then `__ *a__`: marked's first branch hides the `*` before `a`, so the last `*` closes the opener.
    for (const t of ['*__ *a__ b*', '_** _a** b_', '*__x*y__ z', 'q *__ *a__ b* r']) {
      expect(lexBoth(t)).toBe(lexStock(t));
      expect(lexBoth(PRIMED + t)).toBe(lexStock(PRIMED + t));
    }
    expect(stock.lexer('*__ *a__ b*')[0].tokens[0].type).toBe('em');
  });

  // marked applies rules 9-10 to the opener's whole run, the delimiters before it included (a bound that read only the
  // opener refused each of these).
  it('an opener inside a run is decided by the whole run\'s length, as in marked', () => {
    for (const t of ['___(_)_', '___~)_**(_', '____.~_,~_', '___*~~_~_*b']) {
      expect(lexBoth(PRIMED + t)).toBe(lexStock(PRIMED + t));
      expect(lexBoth(t)).toBe(lexStock(t));
    }
  });

  /** Header and delimiter lines with equal and unequal cell counts, escaped pipes, and the lines that end a table. */
  const TABLE_PIECES = ['\n', '|a|b|\n', 'a|b\n', '|a|\n', 'a\n', '\\|a|b\n', 'a\\\\|b|\n', '`|`|b\n', ' |a|b| \n',
    '|-|-|\n', '-|-\n', '|-|\n', '-\n', ':-:|-:\n', '   |:-|\n', '|-|-|-|\n', '- |\n', '> ', '- ', '    ', '\u00a0|', '|',
    'a', ' ', '\u2028', '# '];
  const tables = [...inputs(47, 20_000, TABLE_PIECES, 12)];

  it('20,000 table-shaped texts: tokens are stock\'s, and every refused table is one stock refuses', () => {
    const off = tables.filter((t) => lexBoth(t) !== lexStock(t));
    expect(off.slice(0, 5)).toEqual([]);
    const { lex, tally } = checkedInstance();
    for (const t of tables) lex(t);
    expect(tally.tableUnsound).toBe(0);
    // With no block formula or callout, the bound leaves every table to marked.
    expect(tally.tableRefused).toBe(0);
    // Controls: the sweep holds tables stock reads, and headers stock refuses (`state.rejectedTable`).
    expect(tables.filter((t) => stock.lexer(t).some((k: { type: string }) => k.type === 'table')).length)
      .toBeGreaterThan(1_000);
    const rejecting = new Marked({ breaks: true });
    let rejected = 0;
    rejecting.use({
      tokenizer: {
        table(this: { lexer: { state: { rejectedTable?: string } } }, src: string) {
          const before = this.lexer.state.rejectedTable;
          const token = Tokenizer.prototype.table.call(this, src);
          if (this.lexer.state.rejectedTable !== before) rejected++;
          return token;
        },
      },
    });
    for (const t of tables) rejecting.lexer(t);
    expect(rejected).toBeGreaterThan(5_000);
  });
});

/** Stock's closer and table regex work (calls plus matched characters), plus the bound's own reads, per input character. */
function workPerChar(convert: (s: string) => unknown, input: string) {
  const watched: RegExp[] = [TABLE, INLINE.emStrongRDelimAst, INLINE.emStrongRDelimUnd, INLINE.delRDelim];
  const read = emphasisReadChars();
  let work = 0;
  for (const re of watched) {
    const exec = re.exec;
    re.exec = function (this: RegExp, s: string) {
      const m = exec.call(this, s);
      work += 1 + (m === null ? 0 : m[0].length);
      return m;
    };
  }
  try {
    convert(input);
  } finally {
    for (const re of watched) delete (re as { exec?: unknown }).exec;
  }
  return (work + emphasisReadChars() - read) / input.length;
}

describe('openers with no closer and refused tables stay linear (counted, not timed)', () => {
  // Each text ends with a delimiter that could close, so marked scans to it from every opener.
  it.each([
    ['`*` openers', (n: number) => '*a =\n'.repeat(n) + 'b*'],
    ['`_` openers', (n: number) => '_a =\n'.repeat(n) + 'b_'],
    ['`**` and `***` openers', (n: number) => '**a ***b =\n'.repeat(n) + 'b*'],
    ['`~` and `~~` openers', (n: number) => '~a ~~b =\n'.repeat(n) + 'b~'],
    ['openers after a hidden run', (n: number) => '*__ *a__ =\n'.repeat(n) + 'b*'],
    ['`*` openers inside strikethrough', (n: number) => '~~' + '*a =\n'.repeat(n) + 'b*b~~'],
    // Sibling calls with openers of their own, inside a string whose openers need its tables again after each.
    // Mutation check: with `hold` releasing every enclosing call's tables, however long, the outer string reads its
    // runs again after each sibling (work per character 10 -> 3,001 at n and 12,001 at 4n).
    ['`_` openers between strong text with openers of its own', (n: number) => '_q **_a _a _a _a _a** '.repeat(n)],
  ])('%s', (_, unit) => {
    const refusals = emphasisRefusals();
    for (const input of [unit(1_000), unit(4_000)]) expect(workPerChar(md, input)).toBeLessThanOrEqual(12);
    // Control: stock marked's own work per character grows with n.
    const small = workPerChar((s) => stock.lexer(s), unit(250));
    expect(small).toBeGreaterThan(30);
    expect(workPerChar((s) => stock.lexer(s), unit(1_000))).toBeGreaterThan(3 * small);
    expect(emphasisRefusals() - refusals).toBeGreaterThan(1_000);
  }, 60_000);

  it('refused tables: their rows are never read', () => {
    const unit = (n: number) => 'p\n|a|b|\n|-|\n'.repeat(n);
    const rowReads = (input: string) => {
      const exec = TABLE.exec;
      let reads = 0;
      TABLE.exec = function (this: RegExp, s: string) {
        reads++;
        return exec.call(this, s);
      };
      try {
        md(input);
      } finally {
        delete (TABLE as { exec?: unknown }).exec;
      }
      return reads;
    };
    for (const input of [unit(1_000), unit(4_000)]) {
      expect(workPerChar(md, input)).toBeLessThanOrEqual(12);
      expect(rowReads(input)).toBe(0);
    }
    expect(md(unit(3))).toBe(stock.parse(unit(3)));
    // Control: a table marked takes reads its rows with the rule watched here.
    expect(rowReads('p\n\n|a|\n|-|\n|r|\n')).toBe(1);
  }, 60_000);

  it('the production import path carries the bounds', () => {
    const refusals = emphasisRefusals();
    md('*a\n'.repeat(10) + '*');
    expect(emphasisRefusals() - refusals).toBe(10 - MARKED_DECIDES_FIRST);
    expect(md('*a* ~~b~~ |c|')).toBe(stock.parse('*a* ~~b~~ |c|'));
  });
});

/** Nested emphasis whose every level has openers with no closer, so each level reads its runs. */
const nested = (n: number) => ('*a ' + '_x '.repeat(MARKED_DECIDES_FIRST + 1)).repeat(n) + ' b*'.repeat(n);

describe('run tables held at once stay linear at any nesting depth (counted, not timed)', () => {
  /** The most run-table cells held at once converting `input`, per input character. */
  const peakPerChar = (input: string) => {
    resetEmphasisPeakCells();
    expect(md(input)).toBe(stock.parse(input));
    return emphasisPeakCells() / input.length;
  };

  it('nested emphasis at n and 4n levels', () => {
    const peaks = [100, 400].map((n) => peakPerChar(nested(n)));
    expect(peaks[0]).toBeGreaterThan(0);
    for (const p of peaks) expect(p).toBeLessThanOrEqual(3);
  });

  // Control: a table for every nested call in progress (what each level's runs would hold if every level kept its
  // own) grows with the depth. Mutation check: without `hold`'s release of an enclosing call's tables less than twice
  // as long, the peak above follows this control.
  it('control: the inline calls in progress at once cover text that grows with n per input character', () => {
    const covered = (input: string) => {
      const inline = Lexer.prototype.inlineTokens;
      let live = 0;
      let most = 0;
      Lexer.prototype.inlineTokens = function (this: unknown, src: string, tokens?: unknown[]) {
        live += src.length;
        most = Math.max(most, live);
        try {
          return inline.call(this, src, tokens);
        } finally {
          live -= src.length;
        }
      };
      try {
        md(input);
      } finally {
        Lexer.prototype.inlineTokens = inline;
      }
      return most / input.length;
    };
    const small = covered(nested(100));
    expect(small).toBeGreaterThan(30);
    expect(covered(nested(400))).toBeGreaterThan(3 * small);
  });
});

describe('a delimiter run is read once per inline call (counted, not timed)', () => {
  const OPENER: RegExp = INLINE.emStrongLDelim;

  /** The opener regex's work (calls plus matched characters) per input character. */
  const openerWorkPerChar = (convert: (s: string) => unknown, input: string) => {
    const exec = OPENER.exec;
    let work = 0;
    OPENER.exec = function (this: RegExp, s: string) {
      const m = exec.call(this, s);
      work += 1 + (m === null ? 0 : m[0].length);
      return m;
    };
    try {
      convert(input);
    } finally {
      delete (OPENER as { exec?: unknown }).exec;
    }
    return work / input.length;
  };

  // What the kept match relies on: from a later delimiter of a run, the installed regex takes the rest of the run and
  // the same code point after it, with the same groups.
  it('the installed opener regex matches the rest of the run from inside it', () => {
    for (const d of ['*', '_']) {
      for (const after of ['a', '.', ' ', '\n', '~', '"', '(', '\u{1f600}', '\u00a0', d === '*' ? '_' : '*', '']) {
        for (let run = 2; run <= 5; run++) {
          const text = d.repeat(run) + after + 'z';
          const whole = OPENER.exec(text);
          for (let k = 1; k < run; k++) {
            const m = OPENER.exec(text.slice(k));
            expect([m?.[0], ...(m ?? []).slice(1)]).toEqual([whole?.[0].slice(k), ...(whole ?? []).slice(1)]);
          }
        }
      }
    }
  });

  it.each([
    ['`*` openers', (n: number) => '*'.repeat(n) + 'a*'],
    ['`_` openers', (n: number) => '_'.repeat(n) + 'a_'],
    ['`*` after primed openers', (n: number) => PRIMED + '*'.repeat(n) + 'a*'],
  ])('a run of %s, one closer after it', (_, unit) => {
    const refusals = emphasisRefusals();
    for (const input of [unit(1_000), unit(4_000)]) {
      // marked reads the run from each opener it decides (the first few), the bound once.
      expect(openerWorkPerChar(md, input)).toBeLessThanOrEqual(MARKED_DECIDES_FIRST + 2);
      expect(workPerChar(md, input)).toBeLessThanOrEqual(12);
    }
    expect(md(unit(50))).toBe(inert.parse(unit(50)));
    expect(emphasisRefusals() - refusals).toBeGreaterThan(1_000);
    // Control: stock marked's opener regex reads the rest of the run from every delimiter, so its work grows with n.
    const small = openerWorkPerChar((s) => inert.lexer(s), unit(250));
    expect(small).toBeGreaterThan(30);
    expect(openerWorkPerChar((s) => inert.lexer(s), unit(1_000))).toBeGreaterThan(3 * small);
  }, 60_000);
});
