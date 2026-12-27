/**
 * CCC #1594 — an image's alt, source and title, and a video's or iframe's label and source, read back unchanged over a
 * Markdown round trip. Fork-owned; the rules are editor-ext `ccc/markdown/media-markdown.ts`.
 *
 * The editor's image node keeps no title, so titles are checked on the read-back HTML. Its own file, like each
 * markdown-fidelity-*.spec.ts area; it loads only the built editor-ext.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  htmlToJson,
  jsonToMarkdown,
} from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom, turndownJsdom } from './html-to-markdown';
import { type Json, findAll, md } from './markdown-fixtures.testkit';

const attr = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/\r/g, '&#13;');
const attrs = (values: Record<string, string>): string =>
  Object.entries(values)
    .map(([name, value]) => ` ${name}="${attr(value)}"`)
    .join('');

/** What the read-back HTML of `markdown` holds: its images, links and code, and any element none of them explains. */
const elements = (markdown: string) => {
  const dom = new (turndownJsdom())('');
  try {
    const body = dom.window.document.body;
    body.innerHTML = md(markdown);
    const all = (selector: string): Element[] =>
      Array.from(body.querySelectorAll(selector));
    return {
      images: all('img').map((img) => ({
        alt: img.getAttribute('alt'),
        src: img.getAttribute('src'),
        title: img.getAttribute('title'),
      })),
      links: all('a').map((a) => ({
        text: a.textContent,
        href: a.getAttribute('href'),
      })),
      code: all('code').map((c) => c.textContent),
      other: all(':not(p, img, a, code)').map((e) => e.tagName),
    };
  } finally {
    dom.window.close();
  }
};

/**
 * Three round trips of `html`, each read back as `expected`; the Markdown is the same from the second pass on (a link
 * whose label is its href is then written bare).
 */
const expectStable = (
  html: string,
  expected: Partial<ReturnType<typeof elements>>,
): void => {
  const written: string[] = [];
  for (let pass = 0; pass < 3; pass++) {
    const markdown = htmlToMarkdownReleasingDom(html);
    written.push(markdown);
    expect(elements(markdown)).toEqual({
      images: [],
      links: [],
      code: [],
      other: [],
      ...expected,
    });
    html = md(markdown);
  }
  expect(written[2]).toBe(written[1]);
};

/** `element`, then inline code in the same paragraph: a raw backtick in the element would pair with the code's. */
const beforeCode = (element: string): string =>
  `<p>${element} <code>c</code></p>`;

type Image = { alt: string; src: string; title: string | null };
const img = ({ alt, src, title }: Image): string =>
  `<img${attrs(title === null ? { src, alt } : { src, alt, title })}>`;

describe('an image reads back as written (CCC #1594)', () => {
  it.each<[string, string]>([
    ['quotes and a tag', 'a "b" <img src=x onerror=alert(1)>'],
    ['a final backslash', 'a\\'],
    ['a backslash before a quote', 'a\\"b'],
    ['a backslash before punctuation', 'a\\*b\\_'],
    ['a backtick', 't`u'],
    ['character references', '&copy; &#169; &amp;copy; &notit;'],
    ['parens', 'a (b) c)'],
    ['a line feed', 'a\nb'],
    ['a carriage return and a line feed', 'a\r\nb'],
    ['a blank line and a tag', 'a\n\n<img src=x onerror=alert(1)>'],
  ])('a title holding %s, before inline code', (_name, title) => {
    const image = { alt: 'a', src: 'https://e.x/a.png', title };
    expectStable(beforeCode(img(image)), { images: [image], code: ['c'] });
  });

  it.each<[string, string]>([
    ['a backtick', 'a`b'],
    ['character references', '&copy; &#169; &#xA9; &notit; &lt;b&gt; &amp;'],
    ['a reference with an underscore', '&a_b; &copy_; &copy_'],
    ['a backslash before a reference', '\\&copy; \\\\&x \\'],
    ['brackets and a bang', 'a [b](c) !'],
    ['an image written inside it', '![b](c)'],
    ['highlight and strike markers', '==a== ~b~ ~~c~~'],
    ['highlight markers around a reference', '==&copy;=='],
    ['formulas', '$a$ and $$b$$'],
    ['a tag', '<b>x</b> <!-- y -->'],
    ['emphasis', '*a* _b_'],
  ])('an alt holding %s, before inline code', (_name, alt) => {
    const image = { alt, src: 'https://e.x/a.png', title: null };
    expectStable(beforeCode(img(image)), { images: [image], code: ['c'] });
  });

  it.each<[string, string, string]>([
    ['a backtick', '/a`b.png', '/a%60b.png'],
    ['character references', '/a&copy;b&#169;', '/a&copy;b&#169;'],
    ['spaces and parens', ' /a b (1).png) ', '/a%20b%20%281%29.png%29'],
    ['a newline and a tab', '/a\n\tb', '/a%0A%09b'],
    ['a <', '/<a>', '/%3Ca%3E'],
    ['a backslash', '/a\\)b\\', '/a\\%29b\\'],
  ])('a src holding %s, before inline code', (_name, src, read) => {
    const image = { alt: 'a', src, title: 't' };
    expectStable(beforeCode(img(image)), {
      images: [{ ...image, src: read }],
      code: ['c'],
    });
  });

  it('the issue repro: backticks in alt, src and title at once', () => {
    expectStable(beforeCode(img({ alt: 'a`', src: '/a`b', title: 't`' })), {
      images: [{ alt: 'a`', src: '/a%60b', title: 't`' }],
      code: ['c'],
    });
  });

  it('an image inside a link keeps a reference in its alt', () => {
    const html = `<p><a href="https://e.x">${img({ alt: '&copy;', src: '/a.png', title: null })}</a></p>`;
    expectStable(html, {
      images: [{ alt: '&copy;', src: '/a.png', title: null }],
      links: [{ text: '', href: 'https://e.x' }],
    });
  });

  it('a newline in an alt is written as a space', () => {
    expect(
      htmlToMarkdownReleasingDom('<p><img src="/a.png" alt="a\n\nb"></p>'),
    ).toBe('![a b](/a.png)');
  });

  it('through the editor: the image node keeps its alt and source over three round trips', () => {
    let page = htmlToJson(
      img({ alt: 'a` &copy; "q"', src: '/a`b&lt;.png', title: null }),
    ) as Json;
    for (let pass = 0; pass < 3; pass++) {
      page = htmlToJson(md(jsonToMarkdown(page))) as Json;
      expect(
        findAll(page, 'image').map((node) => [
          node.attrs!.alt,
          node.attrs!.src,
        ]),
      ).toEqual([['a` &copy; "q"', '/a%60b&lt;.png']]);
    }
  });
});

describe('a video and an iframe read back as a link with the same label and source (CCC #1594)', () => {
  it.each<[string, string, string, string]>([
    [
      'a backtick in its src',
      '<video src="/v/a`b.mp4"></video>',
      'a`b.mp4',
      '/v/a%60b.mp4',
    ],
    [
      'spaces and parens in its src',
      '<video src="/v/a (1).mp4"></video>',
      'a (1).mp4',
      '/v/a%20%281%29.mp4',
    ],
    [
      'a label holding Markdown and references',
      `<video${attrs({ src: '/v.mp4', 'aria-label': 'a` [b] &copy; <i> ==c== d\\' })}></video>`,
      'a` [b] &copy; <i> ==c== d\\',
      '/v.mp4',
    ],
    [
      'a label holding link syntax',
      '<video src="/v.mp4" aria-label="a [b](c)"></video>',
      'a [b](c)',
      '/v.mp4',
    ],
  ])('a video with %s, before inline code', (_name, html, text, href) => {
    expectStable(beforeCode(html), { links: [{ text, href }], code: ['c'] });
  });

  it.each<[string, string, string]>([
    ['a backtick', 'https://e.x/a`b', 'https://e.x/a%60b'],
    [
      'a character reference',
      'https://e.x/?a&copy;=1',
      'https://e.x/?a&copy;=1',
    ],
    [
      'underscores and brackets',
      'https://e.x/_a_/[b]',
      'https://e.x/_a_/%5Bb%5D',
    ],
    ['parens', 'https://e.x/a)b', 'https://e.x/a%29b'],
  ])('an iframe whose src holds %s, before inline code', (_name, src, href) => {
    expectStable(beforeCode(`<iframe${attrs({ src })}></iframe>`), {
      links: [{ text: src, href }],
      code: ['c'],
    });
  });
});

describe('a video or iframe source the link rule drops leaves its label as text (CCC #1594)', () => {
  it.each<[string, string, string]>([
    [
      'a javascript: video',
      '<video src="javascript:alert(1)" aria-label="clip"></video>',
      'clip',
    ],
    [
      'a javascript: iframe',
      '<iframe src="JavaScript:alert(1)"></iframe>',
      'JavaScript:alert(1)',
    ],
    ['a video with no src', '<video aria-label="v"></video>', 'v'],
    [
      'a label that starts like a list marker',
      '<video src="javascript:x" aria-label="1) x"></video>',
      '1\\) x',
    ],
  ])('%s', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
    expect(elements(markdown).links).toEqual([]);
    expect(elements(markdown).other).toEqual([]);
  });
});

describe('the upstream media rules media-markdown.ts replaces', () => {
  // `iframeEmbed`, `image` and `video` in turndown.utils.ts stay in the file, unused: an upstream change to them merges
  // cleanly and changes nothing, so it reds here, to be ported to `cccIframe`, `cccImage` and `cccVideo` first.
  it('are pinned', () => {
    const file = join(
      dirname(require.resolve('@docmost/editor-ext/package.json')),
      'src/lib/markdown/utils/turndown.utils.ts',
    );
    const source = readFileSync(file, 'utf8');
    const start = source.indexOf('function iframeEmbed(');
    const end = source.indexOf('\n}\n', source.indexOf('function video('));
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end + 3);
    expect(createHash('sha256').update(body).digest('hex')).toBe(
      'c7d0af8f63bbdfcb82a9fe4f8ede6e4a65f55eb4306bed3d08b253a40c084152',
    );
  });
});

describe('ordinary media are written unchanged (CCC #1594)', () => {
  it.each<[string, string, string]>([
    [
      'an image',
      '<p><img src="https://e.x/a.png?w=1&amp;h=2" alt="A photo" title="The title"></p>',
      '![A photo](https://e.x/a.png?w=1&h=2 "The title")',
    ],
    ['an image with no alt', '<p><img src="s.png"></p>', '![](s.png)'],
    ['an image with no src', '<p>a<img alt="x">b</p>', 'ab'],
    [
      'a video',
      '<video src="/api/files/v/clip.mp4"></video>',
      '[clip.mp4](/api/files/v/clip.mp4)',
    ],
    [
      'a video with a label',
      '<video src="/v.mp4" aria-label="My clip"></video>',
      '[My clip](/v.mp4)',
    ],
    [
      'an iframe',
      '<iframe src="https://www.youtube.com/embed/x" data-type="embed"></iframe>',
      '[https://www.youtube.com/embed/x](https://www.youtube.com/embed/x)',
    ],
    ['an iframe with no src', '<p>a</p><iframe></iframe>', 'a'],
  ])('%s', (_name, html, markdown) => {
    expect(htmlToMarkdownReleasingDom(html)).toBe(markdown);
  });
});
