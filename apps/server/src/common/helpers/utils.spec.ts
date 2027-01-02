import {
  countStringWork,
  growthRatio,
  MAX_GROWTH,
} from '../../editor-compat/string-work.testkit';
import { parseRedisUrl, redactSensitiveUrl, sanitizeFileName } from './utils';

describe('sanitizeFileName', () => {
  describe('default (storage-safe)', () => {
    it.each([
      ['simple.txt', 'simple.txt'],
      ['my page.md', 'my_page.md'],
      ['hash#tag.md', 'hash_tag.md'],
      ['Q4 25% growth.pdf', 'Q4_25%_growth.pdf'],
      ['résumé.docx', 'résumé.docx'],
    ])('keeps legitimate input "%s" → "%s"', (input, expected) => {
      expect(sanitizeFileName(input)).toBe(expected);
    });

    it.each([
      ['file<script>.svg', 'filescript.svg'],
      ['file:name?.pdf', 'filename.pdf'],
      ['evil*pipe|file.txt', 'evilpipefile.txt'],
      ['../traversal.svg', '..traversal.svg'],
      ['..\\windows.svg', '..windows.svg'],
      ['null\u0000byte.txt', 'nullbyte.txt'],
    ])('strips illegal chars from "%s" → "%s"', (input, expected) => {
      expect(sanitizeFileName(input)).toBe(expected);
    });

    it.each([
      ['..%2Fevil.svg', '..evil.svg'],
      ['..%5Cevil.svg', '..evil.svg'],
      ['..%2Ffiles%2Fa%2Fevil.svg', '..filesaevil.svg'],
      ['file%3Aname.txt', 'filename.txt'],
      ['file%00.txt', 'file.txt'],
    ])(
      'decodes percent-encoded path chars before sanitizing "%s" → "%s"',
      (input, expected) => {
        expect(sanitizeFileName(input)).toBe(expected);
      },
    );

    it('handles double-encoded payloads after one decode pass', () => {
      // %252F decodes once to %2F (left as literal — not a path separator
      // after only one decode). Fastify already does one decode at the route
      // layer, so by the time this helper sees it, %252F has become %2F,
      // which we then decode to "/" and strip.
      expect(sanitizeFileName('..%252Fevil.svg')).toBe('..%2Fevil.svg');
      expect(sanitizeFileName('..%2Fevil.svg')).toBe('..evil.svg');
    });

    it('leaves malformed percent sequences alone (not decodable)', () => {
      // %ZZ is not a valid percent encoding — the regex won't match it.
      expect(sanitizeFileName('100%ZZ.txt')).toBe('100%ZZ.txt');
      // standalone % with no hex pair after it
      expect(sanitizeFileName('100% off.txt')).toBe('100%_off.txt');
    });

    it('returns empty for inputs that are entirely illegal', () => {
      expect(sanitizeFileName('..')).toBe('');
      expect(sanitizeFileName('...')).toBe('');
      expect(sanitizeFileName('CON.txt')).toBe('');
    });

    it('caps output at 255 bytes (handled by sanitize-filename internally)', () => {
      const long = 'a'.repeat(500) + '.txt';
      expect(sanitizeFileName(long).length).toBeLessThanOrEqual(255);
    });
  });

  describe('preserveSpaces option', () => {
    it('keeps spaces and # untouched', () => {
      expect(sanitizeFileName('My Page #1.md', { preserveSpaces: true })).toBe(
        'My Page #1.md',
      );
    });

    it('still strips illegal chars and decodes percent-encoding', () => {
      expect(sanitizeFileName('../my page.svg', { preserveSpaces: true })).toBe(
        '..my page.svg',
      );
      expect(
        sanitizeFileName('..%2Fmy page.svg', { preserveSpaces: true }),
      ).toBe('..my page.svg');
    });

    it('preserves accented and unicode chars', () => {
      expect(
        sanitizeFileName('Café & résumé.pdf', { preserveSpaces: true }),
      ).toBe('Café & résumé.pdf');
    });
  });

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

// #267: parseRedisUrl is the single seam the four pooled Redis clients (BullMQ, throttler, general ioredis,
// collab RedisSync) build their ioredis options from. It must surface `tls` for a rediss:// URL, or those
// clients talk plaintext against a transit-encryption-required ElastiCache endpoint and fail at connect.
describe('parseRedisUrl — #267 TLS + AUTH', () => {
  it('emits tls ({}) for a rediss:// URL and extracts the AUTH token as password', () => {
    const cfg = parseRedisUrl(
      'rediss://:s3cr3t-token@my-rg.abc.ng.0001.use1.cache.amazonaws.com:6379',
    );
    expect(cfg.tls).toEqual({});
    expect(cfg.password).toBe('s3cr3t-token');
    expect(cfg.host).toBe('my-rg.abc.ng.0001.use1.cache.amazonaws.com');
    expect(cfg.port).toBe(6379);
  });

  it('leaves tls undefined for a plaintext redis:// URL (no accidental TLS)', () => {
    const cfg = parseRedisUrl('redis://localhost:6379');
    expect(cfg.tls).toBeUndefined();
    expect(cfg.host).toBe('localhost');
  });

  it('still parses db and family alongside tls (no regression to the existing fields)', () => {
    const cfg = parseRedisUrl('rediss://:tok@host:6380/3?family=6');
    expect(cfg.tls).toEqual({});
    expect(cfg.port).toBe(6380);
    expect(cfg.db).toBe(3);
    expect(cfg.family).toBe(6);
  });
});

/**
 * CCC (#319). The serializer must never persist a query string, whatever the path. Upstream redacted only
 * `/api/sso/`; the credential-bearing query strings this deployment actually carries (`?t=` media tickets,
 * `?jwt=` public-share attachment tokens) were not on that list, which is the fail-open shape this replaces.
 */
describe('redactSensitiveUrl', () => {
  it.each([
    ['/login/verify?token=live-session-minting-token', '/login/verify'],
    ['/v1/attachments/abc/media?t=signed-ticket', '/v1/attachments/abc/media'],
    [
      '/api/files/public/abc/x.png?jwt=signed-share-token',
      '/api/files/public/abc/x.png',
    ],
    ['/api/sso/callback?code=abc', '/api/sso/callback'],
    ['/p/page-slug?a=1&b=2', '/p/page-slug'],
  ])('strips the query from "%s"', (input, expected) => {
    expect(redactSensitiveUrl(input)).toBe(expected);
  });

  it.each([
    ['/api/pages/info', '/api/pages/info'],
    ['/', '/'],
    ['', ''],
  ])('leaves a query-less URL "%s" untouched', (input, expected) => {
    expect(redactSensitiveUrl(input)).toBe(expected);
  });

  it('tolerates a nullish url the way the pino serializer can hand it one', () => {
    expect(redactSensitiveUrl(undefined as unknown as string)).toBeUndefined();
  });
});
