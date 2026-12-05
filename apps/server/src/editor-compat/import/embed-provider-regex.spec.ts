import {
  embedProviders,
  getEmbedUrlAndProvider,
} from '../../../../../packages/editor-ext/src/lib/embed-provider';

/**
 * wiki-v2 issue 1032: the YouTube embed regex (packages/editor-ext lib/embed-provider.ts) is linear.
 *
 * Upstream's tail `([\w\-]+)(\S+)?$` re-split every prefix of the video id against the rest of the URL whenever the
 * URL did not match to its end (whitespace after the id), so a 1 MiB URL took minutes in the importers, and in every
 * reader's editor (embed-view.tsx runs each stored `data-src` through it). The fix `([\w\-]+)(?![\w\-])(\S*)$` takes
 * the id's longest run once. These specs pin that `match[5]` (the id the embed URL is built from) and whether it
 * matches at all are unchanged, on real URL shapes and on generated strings, and that the cost is linear.
 */

// Upstream's regex, verbatim, as the reference.
const UPSTREAM_YOUTUBE =
  /^((?:https?:)?\/\/)?((?:www|m|music)\.)?((?:youtube\.com|youtu.be))(\/(?:[\w\-]+\?v=|embed\/|v\/)?)([\w\-]+)(\S+)?$/;

const youtube = embedProviders.find((p) => p.id === 'youtube')!;

function same(url: string): void {
  const before = url.match(UPSTREAM_YOUTUBE);
  const after = url.match(youtube.regex);
  expect({ url, matched: after !== null, id: after?.[5] }).toEqual({ url, matched: before !== null, id: before?.[5] });
}

const REAL_SHAPES = [
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL9tY0BWXOZFt&index=2',
  'http://youtube.com/watch?v=dQw4w9WgXcQ',
  'https://m.youtube.com/watch?v=dQw4w9WgXcQ&feature=share',
  'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
  'https://youtu.be/dQw4w9WgXcQ',
  'https://youtu.be/dQw4w9WgXcQ?t=10',
  'https://youtu.be/dQw4w9WgXcQ?si=AbCdEf-123_x',
  '//www.youtube.com/embed/dQw4w9WgXcQ',
  'https://www.youtube.com/embed/dQw4w9WgXcQ?start=30&autoplay=1',
  'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
  'https://www.youtube.com/v/dQw4w9WgXcQ',
  'https://www.youtube.com/shorts/abcDEF12345',
  'https://www.youtube.com/live/abcDEF12345?feature=shared',
  'https://www.youtube.com/playlist?list=PL9tY0BWXOZFt',
  'https://www.youtube.com/@SomeChannel',
  'https://www.youtube.com/channel/UC1234567890abcdef',
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ#t=1m2s',
  'youtube.com/watch?v=dQw4w9WgXcQ',
  'www.youtube.com/watch?v=dQw4w9WgXcQ',
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ extra',
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ ',
  ' https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  'https://www.youtube.com/watch?v=dQw4w9WgXcQ\n',
  'https://www.youtube.com/',
  'https://www.youtube.com',
  'https://youtuXbe/dQw4w9WgXcQ',
  'https://www.youtube.com/watch?v=',
  'https://www.youtube.com/watch?v=-_-_',
  'https://www.youtube.com/watch?feature=x&v=dQw4w9WgXcQ',
  'https://www.youtube.com/attribution_link?u=/watch%3Fv%3DdQw4w9WgXcQ',
  'https://www.youtube.com/%20dQw4w9WgXcQ',
  'https://www.youtube.com/é',
  'https://www.youtube.com/a b',
  'https://vimeo.com/123456',
];

describe('YouTube embed regex (wiki-v2 issue 1032)', () => {
  it('matches real URL shapes exactly as upstream (same match, same id)', () => {
    for (const url of REAL_SHAPES) same(url);
  });

  it('matches generated strings exactly as upstream (property test, 5,000 cases)', () => {
    // A seeded generator (mulberry32), so a failure reproduces.
    let seed = 1032;
    const rand = () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
    const prefixes = ['', 'https://', 'http://', '//', 'ftp://', 'https:'];
    const hosts = ['', 'www.', 'm.', 'music.', 'w.'];
    const domains = ['youtube.com', 'youtu.be', 'youtuXbe', 'youtube.co', 'youtube.comm'];
    const paths = ['/', '/watch?v=', '/embed/', '/v/', '/x-y_z?v=', '', '/shorts/', '/?v='];
    const atoms = ['a', 'Z', '9', '_', '-', '?', '=', '&', '/', '.', '#', '%', ' ', '\t', '\n', ' ', 'é', '"', '<', 'v'];
    for (let i = 0; i < 5000; i++) {
      let tail = '';
      const n = Math.floor(rand() * 24);
      for (let j = 0; j < n; j++) tail += pick(atoms);
      same(pick(prefixes) + pick(hosts) + pick(domains) + pick(paths) + tail);
    }
  });

  it('is linear on a 1 MiB URL, with and without whitespace after the id', () => {
    const id = 'a'.repeat(1 << 20);
    const cases = [
      `https://www.youtube.com/${id}`, // no whitespace: matches
      `https://www.youtube.com/${id} `, // trailing whitespace: upstream re-split the id ~n² times
      `https://www.youtube.com/watch?v=${id} x`,
      `https://youtu.be/${'a-'.repeat(1 << 19)}\n`,
    ];
    for (const url of cases) {
      const started = performance.now();
      const result = getEmbedUrlAndProvider(url);
      const ms = performance.now() - started;
      expect(['youtube', 'iframe']).toContain(result.provider);
      // Linear work over 1 MiB is a few ms; upstream's regex took minutes on the second case.
      expect(ms).toBeLessThan(1000);
    }
    expect(getEmbedUrlAndProvider(cases[0]).embedUrl).toBe(`https://www.youtube-nocookie.com/embed/${id}`);
    expect(getEmbedUrlAndProvider(cases[1]).provider).toBe('iframe');
  });
});
