/**
 * wiki-v2 issue 1032 — the converter as a child process: the hot spare, exit attribution (the per-principal cooldown and a
 * stopped batch), the global import exit breaker, the data-cap canary's import fence, and the fairness bound under
 * repeated import exits. Against the scripted fixture child (`__fixtures__/scripted.child.cjs`) started through the
 * real launcher, so each failure mode is deterministic. The real child entry has its own spec
 * (content-parse.child-process.real.spec.ts). Gated (src/editor-compat).
 */
import { BadRequestException, Logger } from '@nestjs/common';
import {
  batchConversion,
  CONTENT_PARSE_LIMITS,
  exitStrikesFromEnv,
  ContentParseBusyException,
  ContentParsePool,
  ContentTooComplexException,
  ConversionBudgetExhaustedException,
  ConverterImportsUnavailableException,
  isContentParseRefusal,
  requestQueue,
  type BatchBudgetTurn,
  type ContentParseLimits,
  type ConversionQueue,
} from './content-parse.service';
import { exitOf, fixtureSpawner } from './content-parse.testkit';

const LIMITS: ContentParseLimits = {
  deadlineMs: 300,
  waitMs: 3_000,
  memoryMb: 64,
  dataCapMb: 1536,
  spareChildren: 1,
  maxNodes: 100,
  maxChars: 1_000,
  batchWaitMs: 5_000,
  startupMs: 10_000,
  budgetCapacityMs: 1e12,
  budgetRefillMsPerMinute: 1e12,
  batchOverdraftMs: 1e12,
  smallInputBytes: 0,
  smallAgingMs: 10_000,
  reloadCreditMs: 0,
  exitCooldownMs: 0,
  exitStrikes: 3,
  importBreakerExits: 1_000_000,
  importBreakerWindowMs: 600_000,
};

const pools: ContentParsePool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.close()));
  jest.restoreAllMocks();
});
const logs = { warn: [] as string[], error: [] as string[] };
beforeEach(() => {
  logs.warn = [];
  logs.error = [];
  jest.spyOn(Logger.prototype, 'warn').mockImplementation((m: unknown) => void logs.warn.push(String(m)));
  jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => void logs.error.push(String(m)));
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
});

const makePool = (limits: Partial<ContentParseLimits> = {}, mode: string | string[] = 'normal', platform?: NodeJS.Platform) => {
  const { spawn, spawned } = fixtureSpawner(mode);
  const pool = new ContentParsePool({ ...LIMITS, ...limits }, spawn, undefined, { platform });
  pools.push(pool);
  return { pool, spawned };
};

const q = (principal: string, extra: Partial<ConversionQueue> = {}): ConversionQueue => ({ principal, ...extra }) as ConversionQueue;
const iq = (principal: string): ConversionQueue => ({ principal, class: 'import' });
const bq = (principal: string, budgetTurn: BatchBudgetTurn): ConversionQueue => ({
  principal,
  waitMs: 5_000,
  batch: true,
  budgetTurn,
  class: 'import',
});

/** Resolves once `cond` holds, polling (a state wait, never a timing assertion); rejects after `ms`. */
const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  const by = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > by) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** Each abnormal-exit kind the fixture can produce, and the answer its request gets. */
const DEATHS = [
  ['a deadline kill', 'hang', ContentTooComplexException, 'deadline'],
  ['a heap-limit exit', 'heap-limit', ContentTooComplexException, 'memory'],
  ['a data-cap abort (stderr signature)', 'abort-memory', ContentTooComplexException, 'memory'],
  ['a SIGKILL nobody here sent (kernel memory-pressure kill)', 'sigkill-self', ContentTooComplexException, 'memory'],
  ['an abnormal exit', 'exit', ContentParseBusyException, 'exit'],
] as const;

describe('wiki-v2 issue 1032 the hot spare', () => {
  it('a spare is loaded beside the active child, and only one child converts', async () => {
    const { pool, spawned } = makePool();
    await pool.parse('a', 'html', q('user:A'));
    await until(() => pool.readySpares === 1);
    expect(spawned).toHaveLength(2);
    await pool.parse('b', 'html', q('user:A'));
    expect(spawned).toHaveLength(2); // the active child is reused; the spare stays idle
  });

  it.each(DEATHS)('after %s the next request is answered by the promoted spare, with no load in between', async (_n, content, answer) => {
    // The third child (the spare's replacement) never finishes loading: anything that had to wait for a load would
    // time out (a 503 at waitMs); the request is answered only because the already-loaded spare took over at once.
    const { pool, spawned } = makePool({ deadlineMs: 300 }, ['normal', 'normal', 'never-ready']);
    await pool.parse('warm', 'html', q('user:W'));
    await until(() => pool.readySpares === 1);
    await expect(pool.parse(content, 'html', q('user:A'))).rejects.toBeInstanceOf(answer);
    expect(pool.readySpares).toBe(0); // promoted: the replacement spare is still loading (and never will)
    const started = performance.now();
    await expect(pool.parse('after', 'html', q('user:B'))).resolves.toEqual({ type: 'doc', label: 'after' });
    expect(spawned).toHaveLength(3); // active, promoted spare, the new spare: no child was started for this request
    // Served well inside its wait (3 s): not after any reload. Loose on purpose; the spawn count above is the proof.
    expect(performance.now() - started).toBeLessThan(LIMITS.waitMs);
  });

  it('a waiter queued behind a killed conversion is served by the spare, its wait never spent on a reload', async () => {
    // B's wait (600 ms) covers A's 300 ms deadline but not a reload of the never-ready replacement: B is served.
    const { pool } = makePool({ deadlineMs: 300, waitMs: 600 }, ['normal', 'normal', 'never-ready']);
    await pool.parse('warm', 'html', q('user:W'));
    await until(() => pool.readySpares === 1);
    const a = pool.parse('hang', 'html', q('user:A')).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20)); // A holds the converter
    await expect(pool.parse('b', 'html', q('user:B'))).resolves.toEqual({ type: 'doc', label: 'b' });
    await expect(a).resolves.toBeInstanceOf(ContentTooComplexException);
  });

  it('the deadline kill is SIGKILL, the killed child is gone, and the exit is logged CONVERTER_CHILD_EXIT', async () => {
    const { pool, spawned } = makePool({ deadlineMs: 200 });
    await pool.parse('warm', 'html', q('user:W'));
    await expect(pool.parse('hang', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentTooComplexException);
    // Bounded, so a missing kill fails here instead of hanging the run.
    await Promise.race([exitOf(spawned[0]), new Promise((r) => setTimeout(r, 3_000))]);
    expect(spawned[0].signalCode).toBe('SIGKILL');
    await until(() => logs.error.some((l) => l.startsWith('CONVERTER_CHILD_EXIT')));
    expect(logs.error.find((l) => l.startsWith('CONVERTER_CHILD_EXIT'))).toMatch(
      /^CONVERTER_CHILD_EXIT reason=deadline op=to-json principal=user:A class=edit role=active pid=\d+ code=null signal=SIGKILL$/,
    );
  });

  it.each(DEATHS)('%s is classified and logged with its op and principal (no content)', async (_n, content, _a, reason) => {
    const { pool } = makePool({ deadlineMs: 300 });
    await pool.parse('warm', 'html', q('user:W'));
    await pool.parse(`${content}:SECRET-MARKER`, 'markdown', q('user:A')).catch(() => undefined);
    await until(() => logs.error.some((l) => l.startsWith('CONVERTER_CHILD_EXIT')));
    const line = logs.error.find((l) => l.startsWith('CONVERTER_CHILD_EXIT'));
    expect(line).toContain(`reason=${reason} op=to-json principal=user:A class=edit`);
    expect([...logs.error, ...logs.warn].join('\n')).not.toContain('SECRET-MARKER');
  });

  it('with no spare (spareChildren 0) a kill is followed by a load, as before #1032', async () => {
    const { pool, spawned } = makePool({ spareChildren: 0 });
    await pool.parse('warm', 'html', q('user:W'));
    expect(spawned).toHaveLength(1);
    await expect(pool.parse('hang', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentTooComplexException);
    await expect(pool.parse('after', 'html', q('user:B'))).resolves.toMatchObject({ type: 'doc' });
    expect(spawned).toHaveLength(2);
  });
});

describe('wiki-v2 issue 1032 exit attribution: strikes, then the per-principal cooldown', () => {
  it('production: the 3rd abnormal exit within 10 min starts a 10 min cooldown; the env knob is clamped to 1–20', () => {
    expect(CONTENT_PARSE_LIMITS.exitStrikes).toBe(3);
    expect(CONTENT_PARSE_LIMITS.exitCooldownMs).toBe(600_000);
    expect(exitStrikesFromEnv(undefined)).toBe(3);
    expect(exitStrikesFromEnv('junk')).toBe(3);
    expect(exitStrikesFromEnv('0')).toBe(1);
    expect(exitStrikesFromEnv('7.9')).toBe(7);
    expect(exitStrikesFromEnv('99')).toBe(20);
  });

  it.each(DEATHS)('%s: the first strikes answer exactly as before (no penalty); the 3rd refuses the principal 429 + Retry-After for the cooldown; others are served', async (_n, content, answer) => {
    const { pool } = makePool({ exitCooldownMs: 60_000, exitStrikes: 3 });
    await pool.parse('warm', 'html', q('user:A'));
    for (let strike = 1; strike <= 2; strike++) {
      // An honest oversized input dies the same way: the plain 422/503, and the principal is served right after.
      await expect(pool.parse(content, 'html', q('user:A'))).rejects.toBeInstanceOf(answer);
      expect(pool.strikesOf('user:A')).toBe(strike);
      expect(pool.cooldownLeft('user:A')).toBe(0);
      await expect(pool.parse(`ok${strike}`, 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: `ok${strike}` });
    }
    await expect(pool.parse(content, 'html', q('user:A'))).rejects.toBeInstanceOf(answer); // the 3rd: still its answer
    const err = await pool.parse('again', 'html', q('user:A')).catch((e) => e);
    expect(err).toBeInstanceOf(ConversionBudgetExhaustedException);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({ code: 'conversion_budget_exhausted' });
    expect(err.retryAfterSeconds).toBeGreaterThan(55);
    expect(err.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(isContentParseRefusal(err)).toBe(true);
    // The same human's other request kinds share the key (#642): refused too, import class or not.
    await expect(pool.toHtml('x', iq('user:A'))).rejects.toBeInstanceOf(ConversionBudgetExhaustedException);
    await expect(pool.parse('b', 'html', q('user:B'))).resolves.toEqual({ type: 'doc', label: 'b' });
    expect(logs.warn.filter((l) => l.startsWith('CONVERTER_EXIT_ATTRIBUTED principal=user:A class=edit op=to-json')).map((l) => /strikes=(\S+) cooldownMs=(\d+)/.exec(l)?.slice(1).join(' '))).toEqual(['1/3 0', '2/3 0', '3/3 60000']);
  });

  it('strikes older than the window do not add up', async () => {
    const { pool } = makePool({ exitCooldownMs: 400, exitStrikes: 2 });
    await expect(pool.parse('exit', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(pool.strikesOf('user:A')).toBe(1);
    await until(() => pool.strikesOf('user:A') === 0);
    await expect(pool.parse('exit', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(pool.cooldownLeft('user:A')).toBe(0); // one strike in the window, not two
    await expect(pool.parse('ok', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'ok' });
  });

  it('the cooldown ends: the principal is served again', async () => {
    const { pool } = makePool({ exitCooldownMs: 400, exitStrikes: 1 });
    await expect(pool.parse('exit', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await expect(pool.parse('x', 'html', q('user:A'))).rejects.toBeInstanceOf(ConversionBudgetExhaustedException);
    await until(() => pool.cooldownLeft('user:A') === 0);
    await expect(pool.parse('x', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'x' });
  });

  it("a conversion already waiting for its principal's turn is refused once that principal's running op ends the child", async () => {
    const { pool } = makePool({ exitCooldownMs: 60_000, exitStrikes: 1, deadlineMs: 300 });
    await pool.parse('warm', 'html', q('user:W'));
    const first = pool.parse('hang', 'html', q('user:A')).catch((e) => e);
    const second = pool.parse('sleep:1:second', 'html', q('user:A')).catch((e) => e); // waits for A's own turn
    await expect(first).resolves.toBeInstanceOf(ContentTooComplexException);
    await expect(second).resolves.toBeInstanceOf(ConversionBudgetExhaustedException);
  });

  it('a successful or refused (422/400) conversion is not an abnormal exit: no cooldown', async () => {
    const { pool } = makePool({ exitCooldownMs: 60_000 });
    await expect(pool.parse('too-complex', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentTooComplexException);
    await expect(pool.parse('invalid', 'html', q('user:A'))).rejects.toBeInstanceOf(BadRequestException);
    await expect(pool.parse('ok', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'ok' });
    expect(pool.cooldownLeft('user:A')).toBe(0);
  });

  it('the shared `background` key is never struck or cooled down', async () => {
    const { pool } = makePool({ exitCooldownMs: 60_000, exitStrikes: 1 });
    await expect(pool.parse('exit', 'html', q('background'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await expect(pool.parse('ok', 'html', q('background'))).resolves.toEqual({ type: 'doc', label: 'ok' });
    expect(pool.strikesOf('background')).toBe(0);
  });
});

describe('wiki-v2 issue 1032 a batch whose op ended the child stops at that page', () => {
  it('its next conversion is refused at once (429), even with no cooldown; another batch carries on', async () => {
    const { pool } = makePool({ exitCooldownMs: 0 });
    const zip = batchConversion('file-task:1', null);
    expect(zip.class).toBe('import'); // the zip import is import class
    const turn = (zip as { budgetTurn: BatchBudgetTurn }).budgetTurn;
    await expect(pool.toHtml('first', zip)).resolves.toBe('<p>first</p>');
    await expect(pool.toHtml('exit', zip)).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(turn.exited).toBe(true);
    const started = performance.now();
    await expect(pool.toHtml('sleep:2000:never', zip)).rejects.toBeInstanceOf(ConversionBudgetExhaustedException);
    expect(performance.now() - started).toBeLessThan(1_000); // refused up front: the 2 s conversion never ran
    const other = { admitted: false, overdraftMs: 0 };
    await expect(pool.toHtml('next', bq('batch:file-task:2', other))).resolves.toBe('<p>next</p>');
    expect(logs.warn.some((l) => l.startsWith('CONVERTER_BATCH_STOPPED principal=batch:file-task:1'))).toBe(true);
  });
});

describe('wiki-v2 issue 1032 the global import exit breaker', () => {
  /** End the child with an import-class op of a new principal each time (so no cooldown is involved). */
  const importExits = async (pool: ContentParsePool, n: number, from = 0) => {
    for (let i = from; i < from + n; i++) {
      await expect(pool.parse('exit', 'html', iq(`user:I${i}`))).rejects.toBeInstanceOf(ContentParseBusyException);
    }
  };

  it('past the tolerated import exits in the window, import-class work is refused 503 + Retry-After; edits are served', async () => {
    const { pool } = makePool({ importBreakerExits: 2, importBreakerWindowMs: 60_000 });
    await importExits(pool, 2);
    await expect(pool.parse('ok', 'html', iq('user:N1'))).resolves.toEqual({ type: 'doc', label: 'ok' }); // 2 tolerated
    await importExits(pool, 1, 2); // the third opens it
    expect(pool.importBreakerWaitMs()).toBeGreaterThan(0);
    for (const refused of [
      pool.parse('x', 'html', iq('user:N2')),
      pool.toHtml('x', bq('user:N3', { admitted: false, overdraftMs: 0 })),
      pool.runChildOp('import-format', { script: 'x' }, q('user:N4')), // an import op is import class whatever its queue
    ]) {
      const err = (await (refused as Promise<unknown>).catch((e: unknown) => e)) as ConverterImportsUnavailableException;
      expect(err).toBeInstanceOf(ConverterImportsUnavailableException);
      expect(err.getStatus()).toBe(503);
      expect(err.getResponse()).toMatchObject({ code: 'engine_busy' });
      expect(err.retryAfterSeconds).toBeGreaterThan(50);
      expect(err.retryAfterSeconds).toBeLessThanOrEqual(60);
      expect(isContentParseRefusal(err)).toBe(true);
    }
    // Edit-class work is never gated by it.
    await expect(pool.parse('edit', 'html', q('user:E'))).resolves.toEqual({ type: 'doc', label: 'edit' });
    await expect(pool.serialize({ script: 'sleep:1:exp' }, 'html', q('user:E'))).resolves.toBe('serialized:exp');
    expect(logs.error.some((l) => l.startsWith('CONVERTER_IMPORT_BREAKER_TRIPPED exits=3'))).toBe(true);
  });

  it('edit-class exits never count toward it', async () => {
    const { pool } = makePool({ importBreakerExits: 1, importBreakerWindowMs: 60_000 });
    for (let i = 0; i < 4; i++) {
      await expect(pool.parse('exit', 'html', q(`user:E${i}`))).rejects.toBeInstanceOf(ContentParseBusyException);
    }
    expect(pool.importBreakerWaitMs()).toBe(0);
    await expect(pool.parse('ok', 'html', iq('user:N'))).resolves.toEqual({ type: 'doc', label: 'ok' });
  });

  it('it closes once the window has passed the oldest exits', async () => {
    const { pool } = makePool({ importBreakerExits: 1, importBreakerWindowMs: 500 });
    await importExits(pool, 2);
    await expect(pool.parse('x', 'html', iq('user:N'))).rejects.toBeInstanceOf(ConverterImportsUnavailableException);
    await until(() => pool.importBreakerWaitMs() === 0);
    await expect(pool.parse('x', 'html', iq('user:N'))).resolves.toEqual({ type: 'doc', label: 'x' });
  });

  it('the public queue helpers: a single-file import marks its request queue import class; requests are edits', () => {
    expect(requestQueue({ class: 'import' }).class).toBe('import');
    expect(requestQueue().class).toBeUndefined();
  });
});

describe('wiki-v2 issue 1032 the data-cap canary', () => {
  it('on Linux, a child whose canary failed: import-class work is refused 503 (logged CONVERTER_RLIMIT_MISSING once per child); edits are served', async () => {
    const { pool } = makePool({ spareChildren: 0 }, 'canary-fail', 'linux');
    // The very first request is import class: the child's canary is learned after it loads, before dispatch.
    const first = await pool.parse('x', 'html', iq('user:I')).catch((e) => e);
    expect(first).toBeInstanceOf(ConverterImportsUnavailableException);
    expect(first.why).toBe('rlimit');
    await expect(pool.parse('edit', 'html', q('user:E'))).resolves.toEqual({ type: 'doc', label: 'edit' });
    // Known now: refused at admission.
    const zip = batchConversion('file-task:9', 'U');
    await expect(pool.toHtml('page', zip)).rejects.toBeInstanceOf(ConverterImportsUnavailableException);
    await expect(pool.runChildOp('import-attachments', { script: 'x' }, q('user:U'))).rejects.toBeInstanceOf(
      ConverterImportsUnavailableException,
    );
    expect(logs.error.filter((l) => l.startsWith('CONVERTER_RLIMIT_MISSING'))).toHaveLength(1);
    expect(logs.error.find((l) => l.startsWith('CONVERTER_RLIMIT_MISSING'))).toMatch(/dataCapMb=1536 reason=fixture/);
  });

  it('on Linux, a passing canary lets import-class work through', async () => {
    const { pool } = makePool({ spareChildren: 0 }, 'normal', 'linux');
    await expect(pool.parse('x', 'html', iq('user:I'))).resolves.toEqual({ type: 'doc', label: 'x' });
    expect(logs.error.filter((l) => l.startsWith('CONVERTER_RLIMIT_MISSING'))).toHaveLength(0);
  });

  it('off Linux (dev macOS) the canary is not checked and nothing is refused', async () => {
    const { pool } = makePool({ spareChildren: 0 }, 'canary-fail', 'darwin');
    await expect(pool.parse('x', 'html', iq('user:I'))).resolves.toEqual({ type: 'doc', label: 'x' });
    expect(logs.error.filter((l) => l.startsWith('CONVERTER_RLIMIT_MISSING'))).toHaveLength(0);
  });
});

describe('wiki-v2 issue 1032 small writes interleaved with repeated import exits', () => {
  it('each small write waits at most the one import op in flight (served by the spare, never behind a respawn)', async () => {
    const SMALL = (tag: string) => `sleep:5:${tag}`; // ≤ 12 bytes: small
    const { pool, spawned } = makePool({
      smallInputBytes: 12,
      deadlineMs: 300,
      waitMs: 3_000,
      exitCooldownMs: 600_000,
      importBreakerExits: 1_000_000,
    });
    await pool.parse('warm', 'html', q('user:W'));
    await until(() => pool.readySpares === 1);
    let importsSettled = 0;
    // Four principals' import ops, each killed at the deadline (the worst kind: it holds the converter longest).
    const imports = [1, 2, 3, 4].map((i) =>
      pool
        .parse(`hang:${'x'.repeat(16)}`, 'html', iq(`user:I${i}`))
        .catch((e) => e)
        .finally(() => importsSettled++),
    );
    const waited: number[] = [];
    const smalls: Promise<unknown>[] = [];
    // A small write submitted while each import op is in flight (each import's predecessor has just settled).
    for (let k = 0; k < 4; k++) {
      await until(() => importsSettled === k);
      await new Promise((r) => setTimeout(r, 30)); // import k+1 holds the converter now
      const before = importsSettled;
      smalls.push(
        pool.parse(SMALL(`s${k}`), 'html', q(`user:S${k}`)).then(() => waited.push(importsSettled - before)),
      );
    }
    await Promise.all(smalls);
    const outcomes = await Promise.all(imports);
    expect(outcomes.every((o) => o instanceof ContentTooComplexException)).toBe(true);
    expect(waited).toHaveLength(4);
    expect(Math.max(...waited)).toBeLessThanOrEqual(1);
    // Every import kill was taken over by a spare: 2 at warm-up + one new spare per kill.
    expect(spawned.length).toBe(2 + 4);
  }, 30_000);
});
