/**
 * #626: the REAL conversion worker (the parsers, loaded through ts-node from `src`, as `dist` would load the compiled
 * file). Its output must be exactly what the in-process conversion gives, and input that would block the event loop
 * for seconds on the main thread must leave it free.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import { Logger } from '@nestjs/common';
import { markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson } from '../../collaboration/collaboration.util';
import {
  CONTENT_PARSE_LIMITS,
  closeContentParser,
  ContentParsePool,
  ContentTooComplexException,
  parseUntrustedContent,
  spawnContentParseChild,
  untrustedMarkdownToHtml,
  type ContentParseLimits,
  type ConversionQueue,
} from './content-parse.service';
import { countChars } from './content-parse.worker';

// ts-node compiles the collaboration graph when a worker starts; allow for a slow CI runner.
const STARTUP_MS = 90_000;
jest.setTimeout(180_000);

const pools: ContentParsePool[] = [];
const pool = (limits: Partial<ContentParseLimits>) => {
  // wiki-v2 issue 1032: no hot spare in these pools (each child compiles the parsers through ts-node); the module's shared
  // pool (parseUntrustedContent) keeps the production spare.
  const p = new ContentParsePool({ ...CONTENT_PARSE_LIMITS, startupMs: STARTUP_MS, spareChildren: 0, ...limits }, spawnContentParseChild);
  pools.push(p);
  return p;
};
afterAll(async () => {
  await Promise.all([closeContentParser(), ...pools.map((p) => p.close())]);
});

/** Unique ids are random per conversion; compare everything else. */
const withoutIds = (json: unknown): unknown =>
  JSON.parse(JSON.stringify(json), (key, value) => (key === 'id' && typeof value === 'string' ? undefined : value));

/** The largest gap between main-thread timer ticks while `work` runs. */
const maxLoopLag = async (work: () => unknown): Promise<number> => {
  let last = Date.now();
  let worst = 0;
  const tick = setInterval(() => {
    const now = Date.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 10);
  try {
    await Promise.resolve().then(work).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 30)); // let a tick land after synchronous work
  } finally {
    clearInterval(tick);
  }
  return worst;
};

const HTML = [
  '<h2>Media</h2>',
  '<p>Intro <a href="https://example.com/page">link</a> and <b>bold</b> <i>italic</i> <code>code</code>.</p>',
  '<img src="https://example.com/files/pic.png" alt="A picture" width="320" height="200">',
  '<ul><li><p>one</p><ul><li><p>nested</p></li></ul></li></ul>',
  '<table><tr><th><p>h</p></th></tr><tr><td><p>c</p></td></tr></table>',
  '<div data-type="callout" data-callout-type="info"><p>callout</p></div>',
  '<iframe srcdoc="<p>not content</p>"></iframe>',
  '<pre><code class="language-ts">const a = 1;</code></pre>',
].join('');

const MARKDOWN = ['# Title', '', 'Some *text* and a [link](https://example.com).', '', '- [x] done', '- [ ] todo', '', '| a | b |', '|---|---|', '| 1 | 2 |', '', '```js', 'x()', '```'].join('\n');

/** #716 M9: the pool takes a queue object. */
const q = (principal: string): ConversionQueue => ({ principal });

describe('#626 the real worker converts exactly as the in-process path did', () => {
  it('HTML → JSON', async () => {
    const json = await parseUntrustedContent(HTML, 'html');
    expect(withoutIds(json)).toEqual(withoutIds(htmlToJson(HTML)));
    expect(JSON.stringify(json)).toContain('"id":'); // unique ids are still assigned
  });

  it('Markdown → JSON', async () => {
    const json = await parseUntrustedContent(MARKDOWN, 'markdown');
    expect(withoutIds(json)).toEqual(withoutIds(htmlToJson(await markdownToHtml(MARKDOWN))));
  });

  it('Markdown → HTML (the importers)', async () => {
    await expect(untrustedMarkdownToHtml(MARKDOWN)).resolves.toBe(await markdownToHtml(MARKDOWN));
  });

  it('Markdown → HTML with a lower `maxChars` for the call: the worker refuses longer HTML → 422', async () => {
    const html = await markdownToHtml(MARKDOWN);
    await expect(untrustedMarkdownToHtml(MARKDOWN, undefined, { maxChars: html.length })).resolves.toBe(html);
    await expect(untrustedMarkdownToHtml(MARKDOWN, undefined, { maxChars: html.length - 1 })).rejects.toBeInstanceOf(
      ContentTooComplexException,
    );
  });

  it('an <iframe srcdoc> bomb converts quickly and yields none of the srcdoc content', async () => {
    const bomb = '<p>before</p>' + '<iframe srcdoc="<p>inner</p>"></iframe>'.repeat(2_000) + '<p>after</p>';
    const json = JSON.stringify(await parseUntrustedContent(bomb, 'html'));
    expect(json).toContain('"text":"before"');
    expect(json).toContain('"text":"after"');
    expect(json).not.toContain('inner');
  });
});

describe('#626 the real worker enforces the bounds', () => {
  it('more nodes than the cap → 422', async () => {
    const small = pool({ maxNodes: 500 });
    await expect(small.parse('<p>x</p>'.repeat(1_000), 'html', q('user:A'))).rejects.toBeInstanceOf(ContentTooComplexException);
    await expect(small.parse('<p>x</p>'.repeat(10), 'html', q('user:A'))).resolves.toMatchObject({ type: 'doc' });
  });

  it.each([
    ['HTML nested 30,000 deep', '<div>'.repeat(30_000) + 'x', 'html'],
    ['Markdown quotes nested 5,000 deep', '> '.repeat(5_000) + 'x', 'markdown'],
  ] as const)('%s → 422 at once (it used to be a 500 from a stack overflow)', async (_name, content, format) => {
    // wiki-v2 #757: the bound below measures the stack-overflow refusal, so the shared worker must already be loaded.
    // It is not always: under a `-t` filter this is the run's first conversion, and a previous conversion that lost
    // the worker leaves a replacement to load (the overflow itself is normally caught in the worker and answered
    // `depth`). Starting a worker compiles the parsers through ts-node (~1 s on a dev laptop, longer on a loaded
    // runner). The pool hands the next conversion the replacement's start (`ready()`), and holds the slot until a
    // killed conversion's replacement is ready, so a conversion that succeeds here leaves a loaded worker. Its own wait
    // is the startup bound, so a slow load cannot turn the warm-up into a 503 (`background` is never charged).
    await parseUntrustedContent('<p>x</p>', 'html', { principal: 'background', waitMs: STARTUP_MS });
    const started = Date.now();
    await expect(parseUntrustedContent(content, format)).rejects.toBeInstanceOf(ContentTooComplexException);
    // A stack overflow, not the deadline: the worker's stack matches the main thread's.
    expect(Date.now() - started).toBeLessThan(CONTENT_PARSE_LIMITS.deadlineMs);
  });

  // One long string repeated in many nodes: small input, a huge result. The node cap does not bound it; the character
  // cap does (a 286 MiB result and a crashed import before it, from ~200–300 KiB of input).
  const URL_20K = 'http://x.test/' + 'a'.repeat(20_000);
  const MD_REFS = '[a][r] '.repeat(1_000) + '\n\n[r]: ' + URL_20K + '\n'; // 27 KiB → ~20 Mi characters
  it.each([
    ['Markdown: one reference definition used 1,000 times', () => parseUntrustedContent(MD_REFS, 'markdown')],
    [
      'HTML: one <a href> around 20,000 blocks',
      () => parseUntrustedContent(`<a href="${URL_20K.slice(0, 1_000)}">` + '<p>x</p>'.repeat(20_000) + '</a>', 'html'),
    ],
    ['Markdown → HTML (the importers): the same reference definition', () => untrustedMarkdownToHtml(MD_REFS)],
  ] as const)('%s → 422, never returned to the main thread', async (_name, convert) => {
    // wiki-v2 issue 649: refused by the character cap itself, not by a deadline or memory ending on a slow runner
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      await expect(convert()).rejects.toBeInstanceOf(ContentTooComplexException);
      expect(warn.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringMatching(/^CONTENT_PARSE_TOO_COMPLEX reason=chars /));
    } finally {
      warn.mockRestore();
    }
  });

  it('counts every string, including one shared by many nodes, and stops counting past the limit', () => {
    const href = 'h'.repeat(100);
    const text = (t: string) => ({ type: 'text', text: t, marks: [{ type: 'link', attrs: { href } }] });
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [text('ab'), text('cd')] }] };
    const types = 'doc'.length + 'paragraph'.length + 2 * ('text'.length + 'link'.length);
    expect(countChars(doc, 1e6)).toBe(types + 4 + 2 * 100);
    expect(countChars(doc, 10)).toBeLessThan(200); // bails out, never walks the rest
  });

  it('a payload that blocked the event loop for seconds now leaves it free, and is refused at the deadline', async () => {
    // One table row of many cells: superlinear in ProseMirror's parse (happy-dom 21's selector cache sped up most
    // dense markup, e.g. the `<span>` flood this test used before, ~15× — but not this).
    const row = (cells: number) => '<table><tr>' + '<td>x</td>'.repeat(cells) + '</tr></table>';
    // Control: the in-process parse of under a third of the payload blocks the event loop for over a second.
    const control = row(12_000);
    expect(await maxLoopLag(() => htmlToJson(control))).toBeGreaterThan(1_000);

    const quick = pool({ deadlineMs: 3_000 });
    await quick.parse('<p>warm</p>', 'html', q('user:A')); // load the parsers first, so the deadline is the parse's
    const payload = row(40_000); // ~400 KB; 20k cells alone take ~8 s in-process on a dev laptop
    let outcome: unknown;
    const lag = await maxLoopLag(() =>
      quick.parse(payload, 'html', q('user:A')).catch((e) => {
        outcome = e;
      }),
    );
    expect(outcome).toBeInstanceOf(ContentTooComplexException);
    expect(lag).toBeLessThan(250);
  });
});
