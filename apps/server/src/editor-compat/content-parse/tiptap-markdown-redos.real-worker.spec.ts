/**
 * wiki-v2 #967: runtime evidence for the accepted `@tiptap/core` advisory GHSA-j95f-988m-3j2f (quadratic ReDoS in
 * tiptap's Markdown attribute parsers, `createAtomBlockMarkdownSpec` / `createBlockMarkdownSpec` and
 * `createInlineMarkdownSpec`; fixed in 3.30.5, the fork is on 3.27.1).
 *
 * 1. The payloads are real: the advisory's own proofs, run against the installed @tiptap/core, grow with the square of
 *    their length while equal-length controls stay flat. This case goes red once tiptap is upgraded past the fix.
 * 2. The fork's untrusted Markdown path (`parseUntrustedContent`, `untrustedMarkdownToHtml`: ADR 0031's worker, the
 *    only server path that converts untrusted Markdown) never calls those tokenizers (it converts with `marked`), so the
 *    advisory's payloads at full size settle quickly, inside the deadline, and the main event loop stays free.
 * 3. Even if a tiptap Markdown tokenizer were wired into the worker, the bound holds: a worker that runs the vulnerable
 *    tokenizer is killed at the deadline (422 `content_too_complex`) and the main event loop is never blocked.
 *
 * Run in CI via the `docmost-authz` job's `src/editor-compat` root.
 */
import { createAtomBlockMarkdownSpec, createInlineMarkdownSpec } from '@tiptap/core';
import { Worker } from 'node:worker_threads';
import {
  CONTENT_PARSE_LIMITS,
  closeContentParser,
  ContentParsePool,
  ContentTooComplexException,
  parseUntrustedContent,
  untrustedMarkdownToHtml,
  type ConversionQueue,
} from './content-parse.service';

jest.setTimeout(180_000);
const STARTUP_MS = 90_000;

/** The advisory's block proof: `n` repeated `__QUOTED_0` prefixes in Pandoc-style attributes. */
const blockAttack = (n: number) => `:::probe {${'__QUOTED_0'.repeat(n)}__QUOTED_0__} :::\n`;
const blockControl = (n: number) => `:::probe {${'-'.repeat(n * 10 + 12)}} :::\n`;
/** The advisory's inline proof: a long word-character run with no `=` in shortcode attributes. */
const inlineAttack = (n: number) => `[probe ${'0'.repeat(n)}]`;
const inlineControl = (n: number) => `[probe ${'-'.repeat(n)}]`;

const time = (fn: () => unknown) => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};

/** The largest gap between main-thread timer ticks while `work` runs. */
const maxLoopLag = async (work: () => Promise<unknown>): Promise<number> => {
  let last = performance.now();
  let worst = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 10);
  try {
    await work();
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    clearInterval(tick);
  }
  return worst;
};

const pools: ContentParsePool[] = [];
afterAll(async () => {
  await Promise.all([closeContentParser(), ...pools.map((p) => p.close())]);
});

const q = (principal: string): ConversionQueue => ({ principal });

describe('GHSA-j95f: the advisory payloads are real against the installed @tiptap/core', () => {
  it('the block attribute parser is quadratic; its equal-length control is not', () => {
    const tokenizer = createAtomBlockMarkdownSpec({ nodeName: 'probe' }).markdownTokenizer;
    const run = (s: string) => time(() => tokenizer.tokenize(s, [] as any, {} as any));
    run(blockAttack(64)); // warm the regex engine
    const small = run(blockAttack(512));
    const large = run(blockAttack(2_048));
    const control = run(blockControl(2_048));
    expect(large / small).toBeGreaterThan(6); // 4× the input, ~16× the time
    expect(large).toBeGreaterThan(50 * Math.max(control, 0.5));
  });

  it('the inline shortcode parser is quadratic; its equal-length control is not', () => {
    const tokenizer = createInlineMarkdownSpec({ nodeName: 'probe', selfClosing: true }).markdownTokenizer;
    const run = (s: string) => time(() => tokenizer.tokenize(s, [] as any, {} as any));
    run(inlineAttack(256));
    const small = run(inlineAttack(4_096));
    const large = run(inlineAttack(16_384));
    const control = run(inlineControl(16_384));
    expect(large / small).toBeGreaterThan(6);
    expect(large).toBeGreaterThan(50 * Math.max(control, 0.5));
  });
});

describe('GHSA-j95f through the fork’s untrusted Markdown path (the ADR 0031 worker)', () => {
  beforeAll(async () => {
    // Load the shared worker first, so the deadline below measures the conversion, not ts-node's startup.
    await parseUntrustedContent('<p>warm</p>', 'html', { principal: 'background', waitMs: STARTUP_MS });
  });

  // The advisory's largest measured sizes: a 40,972-byte block token (5.6 s in its report) and a 32,776-byte inline one.
  const PAYLOADS = [
    ['block attributes, 41 KB', blockAttack(4_096)],
    ['inline shortcode, 32 KB', inlineAttack(32_768)],
    ['both, in one document', `${blockAttack(4_096)}\n${inlineAttack(32_768)}\n`],
  ] as const;

  it.each(PAYLOADS)('%s: Markdown → JSON settles inside the deadline with the event loop free', async (_name, payload) => {
    const started = performance.now();
    let outcome: unknown;
    const lag = await maxLoopLag(() =>
      parseUntrustedContent(payload, 'markdown', q('user:redos')).then(
        (json) => (outcome = json),
        (err) => (outcome = err),
      ),
    );
    const ms = performance.now() - started;
    // Either converted (tiptap's tokenizers are not on this path) or refused by the bound; never a hang or a 500.
    if (outcome instanceof Error) expect(outcome).toBeInstanceOf(ContentTooComplexException);
    else expect(outcome).toMatchObject({ type: 'doc' });
    expect(ms).toBeLessThan(CONTENT_PARSE_LIMITS.deadlineMs);
    expect(lag).toBeLessThan(250);
  });

  it.each(PAYLOADS)('%s: Markdown → HTML (the importers) settles inside the deadline with the event loop free', async (_name, payload) => {
    const started = performance.now();
    let outcome: unknown;
    const lag = await maxLoopLag(() =>
      untrustedMarkdownToHtml(payload, q('user:redos')).then(
        (html) => (outcome = html),
        (err) => (outcome = err),
      ),
    );
    const ms = performance.now() - started;
    if (outcome instanceof Error) expect(outcome).toBeInstanceOf(ContentTooComplexException);
    else expect(typeof outcome).toBe('string');
    expect(ms).toBeLessThan(CONTENT_PARSE_LIMITS.deadlineMs);
    expect(lag).toBeLessThan(250);
  });
});

describe('GHSA-j95f if a tiptap Markdown tokenizer were wired into the worker: the bound still holds', () => {
  const TIPTAP_CORE = require.resolve('@tiptap/core');
  /** A worker speaking the content-parse protocol whose Markdown → HTML runs the vulnerable block tokenizer. */
  const spawnWiredWorker = (memoryMb: number) =>
    new Worker(
      `const { parentPort } = require('node:worker_threads');
       const core = require(${JSON.stringify(TIPTAP_CORE)});
       const tokenizer = core.createAtomBlockMarkdownSpec({ nodeName: 'probe' }).markdownTokenizer;
       parentPort.on('message', (req) => {
         tokenizer.tokenize(req.content, [], {});
         parentPort.postMessage({ id: req.id, ok: true, result: '<p>converted</p>' });
       });
       parentPort.postMessage({ ready: true });`,
      { eval: true, resourceLimits: { maxOldGenerationSizeMb: memoryMb, stackSizeMb: 1 } },
    );

  it('an 82 KB block payload (~5 s of regex work) is killed at the deadline: 422, the event loop free', async () => {
    const deadlineMs = 1_000;
    const pool = new ContentParsePool({ ...CONTENT_PARSE_LIMITS, deadlineMs, startupMs: STARTUP_MS }, spawnWiredWorker);
    pools.push(pool);
    await expect(pool.toHtml(':::probe {a="b"} :::\n', q('user:wired'))).resolves.toBe('<p>converted</p>'); // loaded
    const started = performance.now();
    let outcome: unknown;
    const lag = await maxLoopLag(() =>
      pool.toHtml(blockAttack(8_192), q('user:wired')).then(
        (html) => (outcome = html),
        (err) => (outcome = err),
      ),
    );
    expect(outcome).toBeInstanceOf(ContentTooComplexException);
    expect(performance.now() - started).toBeLessThan(deadlineMs + 2_000);
    expect(lag).toBeLessThan(250);
  });
});
