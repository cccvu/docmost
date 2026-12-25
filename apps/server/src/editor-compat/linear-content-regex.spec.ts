import { performance } from 'node:perf_hooks';
import { normalizeFontSize } from '../../../../packages/editor-ext/src/lib/ccc/typography/scale';
import {
  stripColgroupString,
  stripTableColgroups,
} from '../../../../packages/editor-ext/src/lib/ccc/markdown/strip-colgroup';

/**
 * CCC editor-compat test — NOT upstream Docmost code (#1307).
 *
 * Two fork-owned parsers of untrusted text run in linear time with the answers of the regexes they replace:
 * the CSS length in `normalizeFontSize` (`^(-?\d*\.?\d+)\s*(px|pt|em|rem)?$`, quadratic on a long digit run) and the
 * string form of `stripTableColgroups` (`/<colgroup[^>]*>[\s\S]*?<\/colgroup>/gi`, quadratic on repeated unclosed
 * `<colgroup`). Pinned: old-vs-new on a table and a randomized sweep, and adversarial inputs under 1 s.
 */

// The replaced implementations, verbatim.
const OLD_PX_BY_SIZE = [14, 16, 18, 20];
function oldNormalizeFontSize(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (['14px', '18px', '20px'].includes(trimmed)) return trimmed;
  const m = trimmed.trim().toLowerCase().match(/^(-?\d*\.?\d+)\s*(px|pt|em|rem)?$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const px = m[2] === 'pt' ? n * (96 / 72) : m[2] === 'em' || m[2] === 'rem' ? n * 16 : n;
  const nearest = OLD_PX_BY_SIZE.reduce((a, b) => (Math.abs(b - px) < Math.abs(a - px) ? b : a));
  return nearest === 16 ? null : `${nearest}px`;
}
const OLD_COLGROUP_RE = /<colgroup[^>]*>[\s\S]*?<\/colgroup>/gi;
const oldStrip = (s: string) => s.replace(OLD_COLGROUP_RE, '');

const fast = (fn: () => unknown) => {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
};

const rng = (seed: number) => (n: number) => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed % n;
};

describe('normalizeFontSize: a linear CSS length parse, same answers', () => {
  const TABLE = [
    '', '14px', '18px', '20PX', ' 18px ', '16px', '17px', '19px', '12px', '100px', '0px', '-14px', '-0', '0',
    '14', '14.5px', '.5em', '0.875rem', '1em', '1.25rem', '12pt', '15pt', '10.px', '1.2.3px', '..5px', '-.5em',
    '1 px', '1\tpx', '1  rem', 'px', '1pxx', '1 px ', 'em', '-', '.', '1e3px', '+14px', '14px;', 'calc(14px)',
    '١٤px', '14 PX', '18Px', '1.000000px', '0000018px', '20.0px', '1e', 'NaN', 'Infinity',
  ];
  it.each(TABLE)('%j', (raw) => {
    expect(normalizeFontSize(raw)).toBe(oldNormalizeFontSize(raw));
  });

  it('agrees on a randomized sweep', () => {
    const alphabet = ['0', '1', '8', '9', '.', '.', '-', ' ', 'p', 'x', 't', 'e', 'm', 'r', 'X'];
    const r = rng(1307);
    for (let i = 0; i < 30_000; i++) {
      let s = '';
      for (let j = r(12); j > 0; j--) s += alphabet[r(alphabet.length)];
      expect(normalizeFontSize(s)).toBe(oldNormalizeFontSize(s));
    }
  });

  it.each([50_000, 1_000_000])('a %i-character adversarial length parses in under 1 s', (n) => {
    const digits = '1'.repeat(n);
    for (const raw of [`${digits}x`, `${digits}.`, `.${digits}.`, `-${digits}p`, `${digits} ${digits}`, `1${' '.repeat(n)}x`]) {
      expect(fast(() => expect(normalizeFontSize(raw)).toBeNull())).toBeLessThan(1000);
    }
    // A long VALID length still parses linearly, to the same answer.
    const valid = `${'0'.repeat(n)}18.${'0'.repeat(n)}px`;
    expect(fast(() => expect(normalizeFontSize(valid)).toBe('18px'))).toBeLessThan(1000);
  });
});

describe('stripTableColgroups (string form): a linear scan, same answers', () => {
  const TABLE = [
    '',
    'no tables',
    '<table><colgroup><col></colgroup><tbody><tr><td>a</td></tr></tbody></table>',
    '<table><colgroup span="2"><col style="width:10px"><col></colgroup><tbody></tbody></table>',
    '<COLGROUP>x</ColGroup>after',
    '<colgroup>a</colgroup><colgroup>b</colgroup>',
    '<colgroup>a<colgroup>b</colgroup>c</colgroup>',
    '<colgroup',
    '<colgroup>',
    '<colgroup>unclosed',
    '<colgroup x="1" <colgroup>y</colgroup>',
    'a<colgroup</colgroup>b',
    'a<colgroup></colgroup>b',
    '<colgroupx>t</colgroup>',
    '<colgroup>t</colgroup >',
    '<colgroup>\n<col>\n</colgroup>\n',
    '<colgroup>a</colgroup><colgroup>unclosed',
    '<colgroup no-gt</colgroup>',
    '</colgroup><colgroup>a</colgroup>',
    '<col group>a</colgroup>',
    'x<colgroup>İ</colgroup>y',
  ];
  it.each(TABLE)('%j', (html) => {
    expect(stripColgroupString(html)).toBe(oldStrip(html));
    expect(stripTableColgroups(html)).toBe(oldStrip(html));
  });

  it('agrees on a randomized sweep', () => {
    const parts = ['<colgroup', '<COLGROUP', '>', '</colgroup>', '</COLGROUP>', '<col>', 'a', ' ', '<', '/', '\n'];
    const r = rng(145);
    for (let i = 0; i < 30_000; i++) {
      let s = '';
      for (let j = r(10); j > 0; j--) s += parts[r(parts.length)];
      expect(stripColgroupString(s)).toBe(oldStrip(s));
    }
  });

  it.each([100_000, 1_000_000])('%i repeats of an unclosed <colgroup run in under 1 s', (n) => {
    const reps = Math.floor(n / 10);
    for (const html of [
      '<colgroup'.repeat(reps),
      '<colgroup>'.repeat(reps),
      `${'<colgroup>'.repeat(reps)}</colgroup>`,
      `${'<colgroup></colgroup>'.repeat(reps / 2)}<colgroup>`,
    ]) {
      let out = '';
      expect(fast(() => (out = stripColgroupString(html)))).toBeLessThan(1000);
      if (html.length <= 200_000) expect(out).toBe(oldStrip(html));
    }
  });
});
