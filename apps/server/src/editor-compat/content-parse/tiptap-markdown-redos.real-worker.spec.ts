/**
 * wiki-v2 #967, #968: regression test for `@tiptap/core` advisory GHSA-j95f-988m-3j2f (quadratic ReDoS in tiptap's
 * Markdown attribute parsers, `createAtomBlockMarkdownSpec` / `createBlockMarkdownSpec` and `createInlineMarkdownSpec`;
 * fixed in 3.30.5). This spec was #967's runtime evidence on 3.27.1 and pins the fix since #968's upgrade (3.31.3).
 *
 * 1. The fix holds: the advisory's own proofs, run against the installed @tiptap/core's real tokenizers at n and 8n,
 *    grow near-linearly (the best-of time ratio stays far below the 64x a quadratic parser gives) and the largest one
 *    stays under a loose absolute ceiling. Against 3.27.1 both assertions fail (#1204 measured 63x and 73x).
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
import * as path from 'node:path';
import {
  CONTENT_PARSE_LIMITS,
  closeContentParser,
  ContentParsePool,
  ContentTooComplexException,
  parseUntrustedContent,
  untrustedMarkdownToHtml,
  type ConversionQueue,
  type SpawnConverter,
} from './content-parse.service';
import { launchConverter } from './converter-process';

jest.setTimeout(180_000);
const STARTUP_MS = 90_000;

/** The advisory's block proof: `n` repeated `__QUOTED_0` prefixes in Pandoc-style attributes. */
const blockAttack = (n: number) => `:::probe {${'__QUOTED_0'.repeat(n)}__QUOTED_0__} :::\n`;
/** The advisory's inline proof: a long word-character run with no `=` in shortcode attributes. */
const inlineAttack = (n: number) => `[probe ${'0'.repeat(n)}]`;

let sink: unknown;

const time = (fn: () => unknown) => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};

const SAMPLE_MS = 0.5;
const MIN_PAIRS = 3;
const MAX_PAIRS = 41;
const BUDGET_MS = 1_000;

/**
 * Best-of per-call time of `fn(input)`. Each input gets its own repetition count so every sample lasts about 0.5 ms
 * (a long sample is preempted more often, which would bias one input), small and large samples are interleaved, and
 * the minimum is kept: preemption only adds time, so it is the uncontended cost. It runs up to `MAX_PAIRS` pairs,
 * stopping after `BUDGET_MS` once `MIN_PAIRS` are done: a quadratic tokenizer (1 call per sample) still runs 3 pairs.
 */
const growth = (fn: (s: string) => unknown, small: string, large: string) => {
  const repsFor = (s: string): number => {
    fn(s); // warm the regex engine
    return Math.ceil(SAMPLE_MS / Math.max(time(() => fn(s)), 0.001));
  };
  // Each result is kept live in `sink`, so V8 cannot drop the measured call.
  const sample = (s: string, reps: number): number =>
    time(() => {
      for (let i = 0; i < reps; i++) sink = fn(s);
    }) / reps;
  const smallReps = repsFor(small);
  const largeReps = repsFor(large);
  let smallMs = Infinity;
  let largeMs = Infinity;
  let pairs = 0;
  const t0 = performance.now();
  while (pairs < MAX_PAIRS && (pairs < MIN_PAIRS || performance.now() - t0 < BUDGET_MS)) {
    smallMs = Math.min(smallMs, sample(small, smallReps));
    largeMs = Math.min(largeMs, sample(large, largeReps));
    pairs++;
  }
  return { ratio: largeMs / smallMs, smallMs, largeMs, smallReps, largeReps, pairs };
};

/** 8x the input: linear ~8x the time, quadratic ~64x. */
const MAX_RATIO = 20;
/** Per call on the largest payload: 0.3-0.4 ms on 3.31.3 (#968), 0.26-1.2 s on 3.27.1 (#968, #1204). */
const CEILING_MS = 100;

/** Both GHSA-j95f bounds. A failure message carries every measurement, so load can be told apart from a regression. */
const expectNearLinear = (g: ReturnType<typeof growth>) => {
  if (!(g.ratio < MAX_RATIO && g.largeMs < CEILING_MS)) {
    throw new Error(`want ratio < ${MAX_RATIO} and largeMs < ${CEILING_MS}, got ${JSON.stringify(g)}`);
  }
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

describe('GHSA-j95f: the advisory payloads stay near-linear against the installed @tiptap/core', () => {
  it('the estimator itself: linear work at 8x stays under MAX_RATIO and quadratic work exceeds it', () => {
    const linear = (s: string) => {
      let h = 0;
      for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
      return h;
    };
    const quadratic = (s: string) => {
      let h = 0;
      for (let i = 0; i < s.length; i++) for (let j = i; j < s.length; j++) h = (h + s.charCodeAt(j)) | 0;
      return h;
    };
    expectNearLinear(growth(linear, 'x'.repeat(50_000), 'x'.repeat(400_000)));
    expect(() => expectNearLinear(growth(quadratic, 'x'.repeat(250), 'x'.repeat(2_000)))).toThrow(/want ratio/);
  });

  it('the block attribute parser: 8x the input stays well under 64x the time', () => {
    const tokenizer = createAtomBlockMarkdownSpec({ nodeName: 'probe' }).markdownTokenizer;
    const parse = (s: string) => tokenizer.tokenize(s, [] as any, {} as any);
    expectNearLinear(growth(parse, blockAttack(512), blockAttack(4_096)));
  });

  it('the inline shortcode parser: 8x the input stays well under 64x the time', () => {
    const tokenizer = createInlineMarkdownSpec({ nodeName: 'probe', selfClosing: true }).markdownTokenizer;
    const parse = (s: string) => tokenizer.tokenize(s, [] as any, {} as any);
    expectNearLinear(growth(parse, inlineAttack(4_096), inlineAttack(32_768)));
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
  /** A converter child speaking the content-parse protocol whose Markdown → HTML runs both advisory tokenizers. */
  const spawnWiredWorker: SpawnConverter = ({ memoryMb, dataCapMb }) =>
    launchConverter({
      entry: path.join(__dirname, '__fixtures__', 'wired-tokenizer.child.cjs'),
      memoryMb,
      dataCapMb,
      env: { TIPTAP_CORE },
    });

  // Twice the advisory's largest sizes: ~4 s (block) and ~1.5 s (inline) of regex work each on 3.27.1.
  const WIRED = [
    ['an 82 KB block payload', blockAttack(8_192)],
    ['a 64 KB inline payload', inlineAttack(65_536)],
  ] as const;

  it.each(WIRED)('%s converts well inside a 1 s deadline, the event loop free', async (_name, payload) => {
    const deadlineMs = 1_000;
    const pool = new ContentParsePool({ ...CONTENT_PARSE_LIMITS, deadlineMs, startupMs: STARTUP_MS, spareChildren: 0 }, spawnWiredWorker);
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
