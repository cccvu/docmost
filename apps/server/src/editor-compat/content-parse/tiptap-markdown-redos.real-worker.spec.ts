/**
 * wiki-v2 #967, #968: regression test for `@tiptap/core` advisory GHSA-j95f-988m-3j2f (quadratic ReDoS in tiptap's
 * Markdown attribute parsers, `createAtomBlockMarkdownSpec` / `createBlockMarkdownSpec` and `createInlineMarkdownSpec`;
 * fixed in 3.30.5). #967 accepted it on 3.27.1 with this spec as runtime evidence; #968 upgraded past the fix
 * (3.31.3) and turned the evidence into a regression test.
 *
 * 1. The fix holds: the advisory's own proofs, run against the installed @tiptap/core's real tokenizers at n and 8n,
 *    grow near-linearly (the median time ratio stays far below the 64x a quadratic parser gives) and the largest one
 *    stays under a loose absolute ceiling. Against 3.27.1 both assertions fail (#968 measured 56-65x and 0.4-1.2 s).
 * 2. The fork's untrusted Markdown path (`parseUntrustedContent`, `untrustedMarkdownToHtml`: ADR 0031's worker, the
 *    only server path that converts untrusted Markdown) never calls those tokenizers (it converts with `marked`), so the
 *    advisory's payloads at full size settle quickly, inside the deadline, and the main event loop stays free.
 * 3. A fixed tokenizer wired into the real worker converts the advisory's payloads well inside the deadline: the fix,
 *    not the ADR 0031 bound, is what makes them safe (against 3.27.1 the worker is killed at the deadline, 422).
 *    `content-parse.service.spec.ts` keeps proving the deadline kill itself.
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
/** The advisory's inline proof: a long word-character run with no `=` in shortcode attributes. */
const inlineAttack = (n: number) => `[probe ${'0'.repeat(n)}]`;

const time = (fn: () => unknown) => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];

/**
 * Median per-call time of `fn(input)` over 5 samples. Each sample repeats the call enough times to last about 5 ms
 * on the small input (calibrated once, then reused for the large one), so a fixed tokenizer's sub-millisecond calls
 * are measured above timer resolution; a quadratic one calibrates to a single call.
 */
const growth = (fn: (s: string) => unknown, small: string, large: string) => {
  fn(small); // warm the regex engine
  const once = Math.max(time(() => fn(small)), 0.001);
  const reps = Math.min(1_000, Math.ceil(5 / once));
  const sample = (s: string) =>
    time(() => {
      for (let i = 0; i < reps; i++) fn(s);
    }) / reps;
  const perCall = (s: string) => median(Array.from({ length: 5 }, () => sample(s)));
  const smallMs = perCall(small);
  const largeMs = perCall(large);
  return { smallMs, largeMs, ratio: largeMs / smallMs };
};

/** 8x the input: linear ~8x the time, quadratic ~64x. */
const MAX_RATIO = 20;
/** Per call on the largest payload. #968 measured 0.3-0.4 ms on 3.31.3 and 0.4-1.2 s on 3.27.1 (Apple M-series). */
const CEILING_MS = 100;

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

describe('GHSA-j95f: the advisory payloads stay near-linear against the installed @tiptap/core', () => {
  it('the block attribute parser: 8x the input stays well under 64x the time', () => {
    const tokenizer = createAtomBlockMarkdownSpec({ nodeName: 'probe' }).markdownTokenizer;
    const g = growth((s) => tokenizer.tokenize(s, [] as any, {} as any), blockAttack(512), blockAttack(4_096));
    expect(g.ratio).toBeLessThan(MAX_RATIO);
    expect(g.largeMs).toBeLessThan(CEILING_MS);
  });

  it('the inline shortcode parser: 8x the input stays well under 64x the time', () => {
    const tokenizer = createInlineMarkdownSpec({ nodeName: 'probe', selfClosing: true }).markdownTokenizer;
    const g = growth((s) => tokenizer.tokenize(s, [] as any, {} as any), inlineAttack(4_096), inlineAttack(32_768));
    expect(g.ratio).toBeLessThan(MAX_RATIO);
    expect(g.largeMs).toBeLessThan(CEILING_MS);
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

describe('GHSA-j95f: a fixed tiptap Markdown tokenizer wired into the worker converts the advisory payloads', () => {
  const TIPTAP_CORE = require.resolve('@tiptap/core');
  /** A worker speaking the content-parse protocol whose Markdown → HTML runs both advisory tokenizers. */
  const spawnWiredWorker = (memoryMb: number) =>
    new Worker(
      `const { parentPort } = require('node:worker_threads');
       const core = require(${JSON.stringify(TIPTAP_CORE)});
       const block = core.createAtomBlockMarkdownSpec({ nodeName: 'probe' }).markdownTokenizer;
       const inline = core.createInlineMarkdownSpec({ nodeName: 'probe', selfClosing: true }).markdownTokenizer;
       parentPort.on('message', (req) => {
         block.tokenize(req.content, [], {});
         inline.tokenize(req.content, [], {});
         parentPort.postMessage({ id: req.id, ok: true, result: '<p>converted</p>' });
       });
       parentPort.postMessage({ ready: true });`,
      { eval: true, resourceLimits: { maxOldGenerationSizeMb: memoryMb, stackSizeMb: 1 } },
    );

  // Twice the advisory's largest sizes: ~4 s (block) and ~1.5 s (inline) of regex work each on 3.27.1.
  const WIRED = [
    ['an 82 KB block payload', blockAttack(8_192)],
    ['a 64 KB inline payload', inlineAttack(65_536)],
  ] as const;

  it.each(WIRED)('%s converts well inside a 1 s deadline, the event loop free', async (_name, payload) => {
    const deadlineMs = 1_000;
    const pool = new ContentParsePool({ ...CONTENT_PARSE_LIMITS, deadlineMs, startupMs: STARTUP_MS }, spawnWiredWorker);
    pools.push(pool);
    await expect(pool.toHtml(':::probe {a="b"} :::\n', q('user:wired'))).resolves.toBe('<p>converted</p>'); // loaded
    const started = performance.now();
    let outcome: unknown;
    const lag = await maxLoopLag(() =>
      pool.toHtml(payload, q('user:wired')).then(
        (html) => (outcome = html),
        (err) => (outcome = err),
      ),
    );
    // Resolves, never 422: the tokenizer is fixed, so the deadline is never reached.
    expect(outcome).toBe('<p>converted</p>');
    expect(performance.now() - started).toBeLessThan(deadlineMs / 2);
    expect(lag).toBeLessThan(250);
  });
});
