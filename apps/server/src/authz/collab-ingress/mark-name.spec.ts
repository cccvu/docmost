import { performance } from 'node:perf_hooks';
import * as Y from 'yjs';
import { checkFormat, markNameOf, MAX_FORMAT_KEY_LENGTH } from './content-rules';
import { serverSchema } from '../page-write/prelim-content';

/**
 * CCC collab ingress test — NOT upstream Docmost code.
 *
 * A format key's mark name is parsed in linear time with y-tiptap's exact answer (#1307). y-tiptap's
 * `hashedMarkNameRegex` backtracks quadratically on a long key that does not end in a hash, and the guard ran it
 * synchronously on the main thread for every format struct of a frame, so one frame could block the engine for
 * seconds to hours. Pinned here: the old regex and `markNameOf` agree on a table of representative and edge keys and
 * on a randomized sweep, an adversarial key parses in well under 50 ms, and an over-long key is an unknown mark.
 */
const Y_TIPTAP_HASHED = /(.*)(--[a-zA-Z0-9+/=]{8})$/;
const oldMarkNameOf = (key: string): string => Y_TIPTAP_HASHED.exec(key)?.[1] ?? key;

describe('markNameOf: linear, and exactly y-tiptap\'s hashedMarkNameRegex', () => {
  const TABLE: string[] = [
    '',
    'bold',
    'bold--ABCDEFGH',
    'bold--abcd1234',
    'bold--ab+/=123',
    '--ABCDEFGH',
    '-ABCDEFGH',
    'bold-ABCDEFGH',
    'bold--ABCDEFG',
    'bold--ABCDEFGHI',
    'bold--ABCDEFG!',
    'bold--ABCD-FGH',
    'a--b--ABCDEFGH',
    'bold----ABCDEFGH',
    'textStyle--zzzzzzzz',
    'x\n--ABCDEFGH',
    'bold\n--ABCDEFGH',
    'pre\nbold--ABCDEFGH',
    'pre\rbold--ABCDEFGH',
    'pre\u2028bold--ABCDEFGH',
    'pre\u2029bold--ABCDEFGH',
    'a\nb\nc--ABCDEFGH',
    '\n--ABCDEFGH',
    'bold--ABCD\nEFGH',
    'bold--ABCDEFGH\n',
    'b\u0085old--ABCDEFGH', // NEL is not a line terminator for `.`
    'b\tld--ABCDEFGH',
    '😀--ABCDEFGH',
    'bold--ABCDEFG😀',
    '\u00e9--ABCDEFGH',
  ];

  it.each(TABLE)('%j', (key) => {
    expect(markNameOf(key)).toBe(oldMarkNameOf(key));
  });

  it('agrees with the regex on a randomized sweep over the characters that matter', () => {
    const alphabet = ['-', '-', '-', 'A', 'z', '0', '+', '/', '=', '!', '\n', '\r', '\u2028', '\u2029', 'b', ' '];
    let seed = 1307;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let i = 0; i < 20_000; i++) {
      let key = '';
      const len = rand(24);
      for (let j = 0; j < len; j++) key += alphabet[rand(alphabet.length)];
      if (rand(3) === 0) key += '--' + 'ABCDEFGH'.slice(0, 8 - rand(2));
      expect(markNameOf(key)).toBe(oldMarkNameOf(key));
    }
  });

  it.each([100_000, 1_000_000])('an adversarial %i-character key parses in well under 50 ms', (n) => {
    // What made the regex quadratic: a long run its `(.*)` can take, ending in something that is not a hash.
    for (const key of ['a'.repeat(n), '-'.repeat(n), `${'a'.repeat(n)}--ABCDEFG!`, `${'--ABCDEFGH'.repeat(n / 10)}!`]) {
      const t0 = performance.now();
      markNameOf(key);
      expect(performance.now() - t0).toBeLessThan(50);
    }
    // A long hashed key still parses linearly, with the regex's answer.
    const hashed = `${'a'.repeat(n)}--ABCDEFGH`;
    const t0 = performance.now();
    expect(markNameOf(hashed)).toBe('a'.repeat(n));
    expect(performance.now() - t0).toBeLessThan(50);
  });
});

describe('checkFormat: a format key longer than MAX_FORMAT_KEY_LENGTH is an unknown mark', () => {
  it('every schema mark name, hashed, fits under the cap (the cap refuses nothing an honest client writes)', () => {
    const longest = Math.max(...Object.keys(serverSchema().marks).map((m) => m.length));
    expect(longest + 10).toBeLessThan(MAX_FORMAT_KEY_LENGTH);
  });

  it('refuses an over-long key before parsing it, and fast', () => {
    expect(checkFormat(`bold${' '.repeat(MAX_FORMAT_KEY_LENGTH)}`, {})).toEqual({ rule: 'unknown-mark' });
    const key = 'a'.repeat(4_000_000);
    const t0 = performance.now();
    expect(checkFormat(key, {})).toEqual({ rule: 'unknown-mark' });
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it('a null value still only ends a mark, whatever its key (unchanged)', () => {
    expect(checkFormat('a'.repeat(MAX_FORMAT_KEY_LENGTH + 1), null)).toBeNull();
  });

  it('control: the known and hashed keys keep their answers', () => {
    expect(checkFormat('bold', {})).toBeNull();
    expect(checkFormat('bold--ABCDEFGH', {})).toMatchObject({ rule: 'hashed-mark', mark: 'bold' });
    expect(checkFormat('nope', {})).toEqual({ rule: 'unknown-mark' });
  });

  it('the key of a real frame\'s format struct (100k characters) is refused in well under 50 ms', () => {
    const doc = new Y.Doc();
    const t = new Y.XmlText();
    doc.get('default', Y.XmlFragment).insert(0, [t]);
    const key = 'a'.repeat(100_000);
    t.insert(0, 'x', { [key]: {} });
    const decoded = Y.decodeUpdate(Y.encodeStateAsUpdate(doc));
    const fmt = decoded.structs
      .map((s) => (s as Y.Item).content)
      .find((c): c is Y.ContentFormat => c instanceof Y.ContentFormat);
    expect(fmt?.key).toBe(key);
    const t0 = performance.now();
    expect(checkFormat(fmt!.key, fmt!.value)).toEqual({ rule: 'unknown-mark' });
    expect(performance.now() - t0).toBeLessThan(50);
  });
});
