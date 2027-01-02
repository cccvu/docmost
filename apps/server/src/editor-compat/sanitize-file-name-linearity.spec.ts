/**
 * CCC #1307, #1753 — `sanitizeFileName` (common/helpers/utils.ts) stays linear on a long dot/space run, counted with the
 * string-work meter. Fork-owned.
 */
import { sanitizeFileName } from '../common/helpers/utils';
import { countStringWork, growthRatio, MAX_GROWTH } from './string-work.testkit';

describe('sanitizeFileName', () => {
  // wiki-v2 #1307: titles and upload names reach this unbounded, on the main
  // thread. sanitize-filename 1.6.3 trimmed trailing dots and spaces with a
  // quadratic regex (about 15 s at 100,000 repeats); 1.6.4 scans backwards by index,
  // which the count cannot see: the size of that loop is pinned by version only.
  describe('long dot/space runs', () => {
    const SIZES = [50_000, 100_000, 200_000];
    // Reviewed as linear by shape, in run order: a fixed width, one character class, or anchored with one run.
    const LINEAR_REGEXES = [
      /%[0-9a-fA-F]{2}/g,
      /[\/\?<>\\:\*\|"]/g,
      /[\x00-\x1f\x80-\x9f]/g,
      /^\.+$/,
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i,
    ].map(String);
    // those run over more than the 255 characters a truncated name keeps
    const overUntruncated = (regexes: Map<string, number>) =>
      [...regexes].filter(([, length]) => length > 255).map(([name]) => name);

    it.each([
      [
        'does not end the name',
        (n: number) => '. '.repeat(n) + 'x',
        (name: string) => name.slice(0, 255),
      ],
      ['ends the name', (n: number) => 'a' + '. '.repeat(n), () => 'a'],
    ])('is linear on a run that %s', (_label, make, want) => {
      const work = SIZES.map((n) => {
        const name = make(n);
        const counted = countStringWork(() =>
          sanitizeFileName(name, { preserveSpaces: true }),
        );
        expect(counted.result).toBe(want(name));
        expect(counted.work).toBeGreaterThanOrEqual(name.length);
        expect(overUntruncated(counted.regexes)).toEqual(LINEAR_REGEXES);
        return counted.work;
      });
      expect(growthRatio(work)).toBeLessThanOrEqual(MAX_GROWTH);
    });

    it('control: the trailing regex of sanitize-filename 1.6.3 is not in the list', () => {
      const name = '. '.repeat(1_000) + 'x';
      const { regexes } = countStringWork(() => name.replace(/[\. ]+$/, ''));
      expect(overUntruncated(regexes)).toEqual([String(/[\. ]+$/)]);
      expect(LINEAR_REGEXES).not.toContain(String(/[\. ]+$/));
    });

    it('control: a trim that slices off one character at a time fails the growth bound', () => {
      const trim = (name: string) => {
        while (name.endsWith('.') || name.endsWith(' '))
          name = name.slice(0, -1);
        return name;
      };
      const work = SIZES.map((n) => {
        const name = 'a' + '. '.repeat(n);
        return countStringWork(() => trim(name)).work;
      });
      expect(growthRatio(work)).toBeGreaterThan(MAX_GROWTH);
    });

    // 1.6.5 trims again after truncating, which changes stored names that a
    // caller outside this process recomputes (wiki-v2 #1307).
    it('runs sanitize-filename 1.6.4', () => {
      expect(require('sanitize-filename/package.json').version).toBe('1.6.4');
    });
  });
});
