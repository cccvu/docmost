/**
 * #626: the bounds around untrusted-content conversion, tested against a scripted fixture child (no parsers
 * loaded) so each failure mode is deterministic. The real converter is covered in content-parse.real-worker.spec.ts.
 * wiki-v2 issue 1032: the fixture is a child PROCESS started through the real launcher (content-parse.testkit.ts); these
 * specs run with no hot spare and no exit breakers (`NO_SPARE_NO_BREAKERS`), which pin the paths from before wiki-v2 issue 1032; the
 * spare, the cooldown and the import breaker have their own spec (content-parse.child-process.spec.ts).
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import type { ChildProcess } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { BadRequestException } from '@nestjs/common';
import {
  batchConversion,
  CONTENT_PARSE_LIMITS,
  ContentParseBusyException,
  ContentParsePool,
  ContentTooComplexException,
  ConversionBudget,
  ConversionBudgetExhaustedException,
  convertOnBehalfOf,
  isBudgetExempt,
  isContentParseRefusal,
  humanConversionKey,
  identityConversionKey,
  requestQueue,
  userConversionKey,
  type BatchBudgetTurn,
  type ContentParseLimits,
  type ConversionQueue,
} from './content-parse.service';
import { exitOf, fixtureSpawner, NO_SPARE_NO_BREAKERS } from './content-parse.testkit';
import { type ConversionBudgetClock } from './conversion-budget';

const LIMITS: ContentParseLimits = {
  deadlineMs: 400,
  waitMs: 2_000,
  memoryMb: 64,
  maxNodes: 100,
  maxChars: 1_000,
  batchWaitMs: 5_000,
  startupMs: 5_000,
  // Out of the way of the #626/#642 admission specs; the budget has its own block below.
  budgetCapacityMs: 1e12,
  budgetRefillMsPerMinute: 1e12,
  batchOverdraftMs: 1e12,
  // #716: the small class is off here (no fixture input is empty); its own block below turns it on.
  smallInputBytes: 0,
  smallAgingMs: 400,
  // #716: no reload credit unless a spec turns it on (then a reload stops the waiters' clocks, capped per waiter).
  reloadCreditMs: 0,
  ...NO_SPARE_NO_BREAKERS,
};

/** #716 M9: an interactive queue (`waitMs` absent = the pool's own wait). */
const q = (principal: string, waitMs?: number): ConversionQueue => ({ principal, waitMs });
/** #716 M9: a batch queue always carries its turn; a fresh one when the caller has none. */
const bq = (principal: string, waitMs: number, budgetTurn: BatchBudgetTurn = { admitted: false, overdraftMs: 0 }): ConversionQueue => ({
  principal,
  waitMs,
  batch: true,
  budgetTurn,
});

/**
 * A pool over the fixture that counts how many workers it started. `mode` is the fixture's start-up behavior; a list
 * gives each successive worker its own (the last one repeats). `budgetClock` replaces the budget's default
 * (monotonic) clock, for the specs that advance time past a refill.
 */
const makePool = (
  limits: Partial<ContentParseLimits> = {},
  mode: string | string[] = 'normal',
  budgetClock?: ConversionBudgetClock,
) => {
  const { spawn, spawned } = fixtureSpawner(mode);
  const merged = { ...LIMITS, ...limits };
  const budget = budgetClock ? new ConversionBudget(merged, budgetClock) : undefined;
  return { pool: new ContentParsePool(merged, spawn, budget), spawned };
};

/** The largest gap between main-thread timer ticks while `work` runs: how long the event loop was blocked. */
const maxLoopLag = async (work: Promise<unknown>): Promise<number> => {
  let last = Date.now();
  let worst = 0;
  const tick = setInterval(() => {
    const now = Date.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 10);
  try {
    await work.catch(() => undefined);
  } finally {
    clearInterval(tick);
  }
  return worst;
};

/** Resolves once `cond` holds, polling; rejects after `ms`. */
const until = async (cond: () => boolean, ms = 3_000): Promise<void> => {
  const by = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > by) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const pools: ContentParsePool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.close()));
});
const track = <T extends { pool: ContentParsePool }>(t: T): T => {
  pools.push(t.pool);
  return t;
};

describe('#626 conversion results', () => {
  it('returns the worker result, and reuses one warm worker across conversions', async () => {
    const { pool, spawned } = track(makePool());
    await expect(pool.parse('a', 'html', q('user:1'))).resolves.toEqual({ type: 'doc', label: 'a' });
    await expect(pool.parse('b', 'markdown', q('user:1'))).resolves.toEqual({ type: 'doc', label: 'b' });
    await expect(pool.toHtml('c', q('user:2'))).resolves.toBe('<p>c</p>');
    expect(spawned).toHaveLength(1);
  });

  it('Markdown → HTML: `maxChars` lowers the cap for one call (→ 422), and never raises it past the limit', async () => {
    const { pool } = track(makePool({ maxChars: 100 }));
    const md = (n: number) => 'x'.repeat(n); // the fixture answers `<p>${md}</p>`: n + 7 characters
    await expect(pool.toHtml(md(23), q('user:1'), 30)).resolves.toBe(`<p>${md(23)}</p>`);
    await expect(pool.toHtml(md(24), q('user:1'), 30)).rejects.toBeInstanceOf(ContentTooComplexException);
    await expect(pool.toHtml(md(93), q('user:1'))).resolves.toBe(`<p>${md(93)}</p>`); // the limit, by default
    await expect(pool.toHtml(md(94), q('user:1'), 10_000)).rejects.toBeInstanceOf(ContentTooComplexException);
  });

  it('content that does not convert is 400 "Invalid content format" (as before)', async () => {
    const { pool } = track(makePool());
    const err = await pool.parse('invalid', 'html', q('user:1')).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe('Invalid content format');
  });

  it('too many nodes (or nesting too deep) is 422 content_too_complex', async () => {
    const { pool } = track(makePool());
    const err = await pool.parse('too-complex', 'html', q('user:1')).catch((e) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect(err.getStatus()).toBe(422);
    expect(err.getResponse()).toMatchObject({ code: 'content_too_complex' });
  });
});

describe('#626 the bounds', () => {
  it('a conversion past the deadline is stopped (even a synchronous loop) → 422; the event loop never blocks; the next one gets a fresh worker', async () => {
    const { pool, spawned } = track(makePool());
    const started = Date.now();
    const hang = pool.parse('hang', 'html', q('user:1'));
    const lag = await maxLoopLag(hang);
    await expect(hang).rejects.toBeInstanceOf(ContentTooComplexException);
    expect(Date.now() - started).toBeLessThan(LIMITS.deadlineMs + 3_000);
    expect(lag).toBeLessThan(200);
    await expect(pool.parse('after', 'html', q('user:1'))).resolves.toEqual({ type: 'doc', label: 'after' });
    expect(spawned).toHaveLength(2);
  });

  it('a conversion that exhausts the heap cap kills only the worker → 422; this process carries on', async () => {
    const { pool, spawned } = track(makePool({ deadlineMs: 20_000 }));
    const err = await pool.parse('heap-limit', 'html', q('user:1')).catch((e) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    await expect(pool.parse('after', 'html', q('user:1'))).resolves.toEqual({ type: 'doc', label: 'after' });
    expect(spawned).toHaveLength(2);
  }, 30_000);

  it('a worker that dies mid-conversion is 503 engine_busy (retryable), and is replaced', async () => {
    const { pool, spawned } = track(makePool());
    const err = await pool.parse('exit', 'html', q('user:1')).catch((e) => e);
    expect(err).toBeInstanceOf(ContentParseBusyException);
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toMatchObject({ code: 'engine_busy' });
    await expect(pool.parse('after', 'html', q('user:1'))).resolves.toEqual({ type: 'doc', label: 'after' });
    expect(spawned).toHaveLength(2);
  });

  it.each([['never-ready'], ['throw-on-load']])(
    'a worker that cannot start (%s) fails closed with 503 — never a conversion on the main thread',
    async (mode) => {
      const { pool } = track(makePool({ startupMs: 300 }, mode));
      await expect(pool.parse('a', 'html', q('user:1'))).rejects.toBeInstanceOf(ContentParseBusyException);
    },
  );
});

describe('#626 the worker is replaced whenever it is lost', () => {
  it('a worker that failed to start is dropped: the next conversion after the start backoff starts a new one and succeeds', async () => {
    // wiki-v2 issue 1094: not before the backoff (content-parse.child-process.spec.ts pins it); short here.
    const { spawn, spawned } = fixtureSpawner(['throw-on-load', 'normal']);
    const pool = track({ pool: new ContentParsePool({ ...LIMITS, startupMs: 300 }, spawn, undefined, { startBackoff: { baseMs: 200, maxMs: 200 } }), spawned }).pool;
    await expect(pool.parse('a', 'html', q('user:1'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await new Promise((r) => setTimeout(r, 250));
    await expect(pool.parse('b', 'html', q('user:1'))).resolves.toEqual({ type: 'doc', label: 'b' });
    expect(spawned).toHaveLength(2);
  });

  it('a worker that dies while idle is replaced, so the next conversion is not handed to a dead worker', async () => {
    const { pool, spawned } = track(makePool({ deadlineMs: 5_000 }));
    await pool.parse('a', 'html', q('user:1'));
    spawned[0].kill('SIGKILL');
    await exitOf(spawned[0]);
    const started = Date.now();
    // Handed to the dead worker, this would wait out the deadline and answer a wrong 422.
    await expect(pool.parse('b', 'html', q('user:1'))).resolves.toEqual({ type: 'doc', label: 'b' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(spawned).toHaveLength(2);
  });

  it('a worker killed by a job is replaced at once, before any next conversion asks for one', async () => {
    const { pool, spawned } = track(makePool());
    await expect(pool.parse('hang', 'html', q('user:1'))).rejects.toBeInstanceOf(ContentTooComplexException);
    await until(() => spawned.length === 2);
  });
});

describe('#626 admission and fairness', () => {
  it('no turn within the wait budget → 503 engine_busy; nothing is queued behind it', async () => {
    const { pool } = track(makePool({ waitMs: 150, deadlineMs: 5_000 }));
    const long = pool.parse('sleep:800', 'html', q('user:A'));
    const started = Date.now();
    await expect(pool.parse('b', 'html', q('user:B'))).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(Date.now() - started).toBeLessThan(1_000);
    await expect(long).resolves.toMatchObject({ type: 'doc' });
  });

  it("one principal's concurrent conversions wait for each other, so another principal is served in between", async () => {
    const { pool } = track(makePool({ deadlineMs: 5_000, waitMs: 5_000 }));
    const done: string[] = [];
    const a1 = pool.parse('sleep:200:a1', 'html', q('user:A')).then(() => done.push('a1'));
    const a2 = pool.parse('sleep:200:a2', 'html', q('user:A')).then(() => done.push('a2'));
    const a3 = pool.parse('sleep:200:a3', 'html', q('user:A')).then(() => done.push('a3'));
    await new Promise((r) => setTimeout(r, 20)); // B arrives after all of A's are submitted
    const b = pool.parse('sleep:200:b', 'html', q('user:B')).then(() => done.push('b'));
    await Promise.all([a1, a2, a3, b]);
    // Without the per-principal gate, B would wait behind all three of A's (FIFO on the worker).
    expect(done.indexOf('b')).toBeLessThan(done.indexOf('a3'));
    expect(done.indexOf('b')).toBe(1);
  });

  it('a batch queue may wait longer than a request: it is served where a request would get 503', async () => {
    const { pool } = track(makePool({ waitMs: 150, deadlineMs: 5_000 }));
    const long = pool.parse('sleep:800', 'html', q('user:A'));
    await expect(pool.parse('b', 'html', q('user:B'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await expect(pool.parse('c', 'html', q('batch:file-task:1', 3_000))).resolves.toEqual({ type: 'doc', label: 'c' });
    await long;
  });

  it('forgets a principal once it has nothing queued or running (no per-principal state leaks)', async () => {
    const { pool } = track(makePool());
    await Promise.all([pool.parse('a', 'html', q('user:A')), pool.parse('b', 'html', q('user:B'))]);
    await pool.parse('exit', 'html', q('user:C')).catch(() => undefined);
    // C's turn is released once the replacement worker is ready (#642), then C is forgotten too.
    const principals = (pool as unknown as { principals: Map<string, unknown> }).principals;
    await until(() => principals.size === 0);
  });
});

describe('#642 one principal never causes another principal\'s 503', () => {
  it('the production limits: wait > deadline + lag, a reload is credited (≤3.5 s), and all of it fits the 20 s relay', () => {
    const { waitMs, deadlineMs, reloadCreditMs } = CONTENT_PARSE_LIMITS;
    // #716: a killed conversion holds the worker until its replacement is ready, and that reload stops the waiters'
    // clocks (credited up to reloadCreditMs), so the wait itself only has to cover one deadline-length conversion + lag.
    expect(reloadCreditMs).toBe(3_500);
    expect(waitMs).toBeGreaterThanOrEqual(deadlineMs + 1_000);
    expect(waitMs + deadlineMs).toBeLessThanOrEqual(15_000); // no reload: the pre-#716 worst case, not raised
    expect(waitMs + reloadCreditMs + deadlineMs).toBeLessThan(20_000); // with one reload: the relay's 20 s
  });

  it('#716: a reload is credited to the waiters — served, where without the credit the same wait is a 503', async () => {
    // A's conversion is killed at 300 ms and the replacement loads for 600 ms: B waits ~900 ms of wall time with a
    // 500 ms wait. Credited (cap 1 s): its clock stopped for the reload, so it is served.
    const credited = track(makePool({ deadlineMs: 300, waitMs: 500, reloadCreditMs: 1_000 }, ['normal', 'slow-ready:600']));
    await credited.pool.parse('warm', 'html', q('user:A'));
    const a = credited.pool.parse('hang', 'html', q('user:A')).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20)); // A holds the worker
    await expect(credited.pool.parse('sleep:10', 'html', q('user:B'))).resolves.toMatchObject({ type: 'doc' });
    await expect(a).resolves.toBeInstanceOf(ContentTooComplexException);
  });

  it('#716: the credit is capped per waiter (a reload longer than reloadCreditMs still counts the rest)', async () => {
    // Same, with a 100 ms cap: B's clock runs for 500 of the 600 ms reload → 300 + 500 > 500 → 503.
    const capped = track(makePool({ deadlineMs: 300, waitMs: 500, reloadCreditMs: 100 }, ['normal', 'slow-ready:600']));
    await capped.pool.parse('warm', 'html', q('user:A'));
    const a = capped.pool.parse('hang', 'html', q('user:A')).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20));
    await expect(capped.pool.parse('sleep:10', 'html', q('user:B'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await expect(a).resolves.toBeInstanceOf(ContentTooComplexException);
  });

  it("a conversion that killed the worker keeps its principal's turn until the replacement is ready: a newcomer goes first", async () => {
    // The replacement loads for 700 ms. #716: the newcomer spends that reload inside its wait (the slot is held
    // until the replacement is ready), so its wait is sized to cover it: the bound the production limits pin.
    const { pool, spawned } = track(makePool({ deadlineMs: 300, waitMs: 1_500 }, ['normal', 'slow-ready:700']));
    await pool.parse('warm', 'html', q('user:A'));
    const order: string[] = [];
    const a1 = pool.parse('hang', 'html', q('user:A')).catch((e) => e);
    // A's next conversion is already waiting for A's turn (with a wait long enough to outlast the reload).
    const a2 = pool.parse('sleep:50', 'html', q('user:A', 5_000)).then(() => order.push('a2'));
    await until(() => spawned.length === 2); // a1 was killed at the deadline; its replacement is loading
    const b = pool.parse('sleep:50', 'html', q('user:B')).then(() => order.push('b'));
    await expect(a1).resolves.toBeInstanceOf(ContentTooComplexException);
    // Without the hold, a2 takes the slot ahead of b once the load is done, and b waits a whole extra conversion.
    await b;
    await a2;
    expect(order).toEqual(['b', 'a2']);
  });

  it('the killed conversion is answered at once, not after the reload', async () => {
    const { pool } = track(makePool({ deadlineMs: 300 }, ['normal', 'slow-ready:1500']));
    await pool.parse('warm', 'html', q('user:A'));
    const started = Date.now();
    await expect(pool.parse('hang', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentTooComplexException);
    expect(Date.now() - started).toBeLessThan(1_200);
    // …and the principal is forgotten once the reload releases its turn.
    const principals = (pool as unknown as { principals: Map<string, unknown> }).principals;
    expect(principals.has('user:A')).toBe(true);
    await until(() => !principals.has('user:A'), 5_000);
  });

  it('a principal looping deadline-length conversions, with slow reloads, never gets a newcomer refused', async () => {
    const deadlineMs = 300;
    // #716: the reload is inside the newcomer's wait, so the wait covers deadline + reload (300 + 250) with margin.
    const { pool, spawned } = track(makePool({ deadlineMs, waitMs: 900 }, ['normal', 'slow-ready:250']));
    await pool.parse('warm', 'html', q('user:A'));
    let stop = false;
    // A closed loop, three deep: every conversion runs to the deadline and kills the worker.
    const abuse = async () => {
      while (!stop) await pool.parse('hang', 'html', q('user:A', 5_000)).catch(() => undefined);
    };
    const loops = [abuse(), abuse(), abuse()];
    const outcomes: string[] = [];
    const newcomer = (i: number) =>
      pool.parse('sleep:20', 'html', q(`user:N${i}`)).then(
        () => 'ok',
        (e: Error) => e.constructor.name,
      );
    try {
      for (let i = 0; i < 5; i++) {
        // The worst moment: just after a kill, while the replacement loads.
        const killed = spawned.length;
        await until(() => spawned.length > killed, 5_000);
        outcomes.push(await newcomer(i));
      }
      for (let i = 5; i < 9; i++) {
        await new Promise((r) => setTimeout(r, 40 + 70 * (i - 5))); // other moments of the cycle
        outcomes.push(await newcomer(i));
      }
    } finally {
      stop = true;
      await Promise.all(loops);
    }
    expect(outcomes).toEqual(Array(9).fill('ok'));
  }, 30_000);

  it("one human's request, zip import and validate-content share ONE key: another principal waits behind one of them", async () => {
    const direct = userConversionKey('U');
    const validation = await convertOnBehalfOf(userConversionKey('U'), async () => requestQueue());
    const zip = batchConversion('file-task:1', 'U');
    expect([validation.principal, zip.principal]).toEqual([direct, direct]);
    expect(validation.waitMs).toBe(CONTENT_PARSE_LIMITS.waitMs);
    expect(zip.waitMs).toBe(CONTENT_PARSE_LIMITS.batchWaitMs); // the import keeps its long wait

    // Order, not time: the waits only keep a slow runner from answering busy. U's 2nd and 3rd wait for U's turn before
    // they queue for the converter, so only U's 1st is ahead of B there (the turn and the converter queue are FIFO).
    // The real zip queue (batch, import lane) is 2nd, and B is submitted once it is queued: under a turn of its own the
    // zip import would reach the converter ahead of B.
    const { pool } = track(makePool({ deadlineMs: 5_000, waitMs: 5_000 }));
    const done: string[] = [];
    const u = [q(direct), zip, validation].map((queue) =>
      pool.parse('sleep:350', 'html', queue).then(() => done.push('u')),
    );
    await new Promise((r) => setImmediate(r));
    const b = pool.parse('b', 'html', q('user:B')).then((r) => {
      done.push('b');
      return r;
    });
    // One awaited set, so a failed B leaves no U conversion unawaited.
    const [, , , result] = await Promise.all([...u, b]);
    expect(result).toEqual({ type: 'doc', label: 'b' });
    // One key: B is served right after U's first. Three keys, or one queue for everyone: B waits behind all three.
    expect(done).toEqual(['u', 'b', 'u', 'u']);
  }, 30_000);

  it('work no human started keeps its own key; a request with no actor and no named human is `background`', async () => {
    expect(batchConversion('file-task:1', null).principal).toBe('batch:file-task:1');
    expect(requestQueue().principal).toBe('background');
    expect((await convertOnBehalfOf(undefined, async () => requestQueue())).principal).toBe('background');
  });

  it('wiki-v2 issue 1055: a batch is import class unless its caller names another class', () => {
    expect(batchConversion('file-task:1', 'U').class).toBe('import');
    expect(batchConversion('export:x', 'U', { class: 'edit' }).class).toBe('edit');
  });
});

/**
 * #642 worker-time budget. One abuser looping deadline-length conversions can keep the single worker busy back to
 * back (7 s + kill + reload > the 8 s wait), refusing other people's small writes busy. Each human key has a bucket of
 * worker time; an empty one is refused at admission with 429 + Retry-After.
 * Real fixture workers (they do not run under fake timers). wiki-v2 #736: the budget and the admission wait run on the
 * monotonic clock, so stepping the wall clock moves neither. Time past a refill is advanced on an INJECTED budget
 * clock (`ahead`, `budgetClock`); `wallStep` steps `Date.now`, for the specs proving a wall-clock step changes nothing.
 */
describe('#642 the per-principal worker-time budget', () => {
  let ahead = 0;
  let wallStep = 0;
  const budgetClock: ConversionBudgetClock = { now: () => performance.now() + ahead };
  beforeEach(() => {
    ahead = 0;
    wallStep = 0;
    const realNow = Date.now.bind(Date);
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + wallStep);
  });
  afterEach(() => jest.restoreAllMocks());

  /** Spend `user:A`'s budget with one conversion killed at the deadline; resolves once its reload is charged too. */
  const spend = async (pool: ContentParsePool, spawned: ChildProcess[]) => {
    await expect(pool.parse('hang', 'html', q('user:A'))).rejects.toBeInstanceOf(
      ContentTooComplexException,
    );
    await until(() => spawned.length === 2);
    await pool.parse('warm', 'html', q('background')); // the replacement is ready, so its reload has been charged
  };

  it('the production budget: 30 s burst, 15 s a minute; a 1 MiB page every 20 s at the deadline-length worst case per minute fits', () => {
    expect(CONTENT_PARSE_LIMITS.budgetCapacityMs).toBe(30_000);
    expect(CONTENT_PARSE_LIMITS.budgetRefillMsPerMinute).toBe(15_000);
    // A legit heavy writer: ~1 MiB every 20 s at ≤4 s a conversion in production uses ≤12 s a minute.
    expect(3 * 4_000).toBeLessThan(
      CONTENT_PARSE_LIMITS.budgetRefillMsPerMinute,
    );
    // The burst holds at least four deadline-length conversions with a worst-case 3.5 s reload each.
    expect(CONTENT_PARSE_LIMITS.budgetCapacityMs).toBeLessThanOrEqual(
      4 * (CONTENT_PARSE_LIMITS.deadlineMs + 3_500),
    );
  });

  it('a killed conversion is charged up to its kill, and the reload it caused is charged once the worker is back', async () => {
    const deadlineMs = 200;
    const { pool, spawned } = track(
      makePool(
        { deadlineMs, budgetCapacityMs: 10_000, budgetRefillMsPerMinute: 0 },
        ['normal', 'slow-ready:150'],
      ),
    );
    await pool.parse('warm', 'html', q('background'));
    const hang = pool.parse('hang', 'html', q('user:A')).catch((e) => e);
    await expect(hang).resolves.toBeInstanceOf(ContentTooComplexException);
    const afterRun = pool.budgetLeft('user:A');
    expect(afterRun).toBeLessThanOrEqual(10_000 - deadlineMs); // the conversion, to its kill
    await until(() => pool.budgetLeft('user:A') < afterRun - 100, 5_000); // + the ~150 ms reload
    expect(pool.budgetLeft('user:A')).toBeGreaterThan(
      10_000 - deadlineMs - 1_500,
    );
  });

  /** Every main-thread setTimeout fires 50 ms early while `work` runs (a real one can fire ~1 ms early). */
  const withEarlyTimers = async <T>(work: () => Promise<T>): Promise<T> => {
    const real = global.setTimeout;
    const early = jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
        real(fn, Math.max(0, (ms ?? 0) - 50), ...args)) as typeof setTimeout);
    try {
      return await work();
    } finally {
      early.mockRestore();
    }
  };

  it('#734 a deadline timer that fires early re-arms: a conversion is never killed before its full deadline', async () => {
    // The kill timer is only honored if it re-checks the elapsed time (without the re-arm: killed and charged at
    // ~150 ms).
    const deadlineMs = 200;
    const { pool } = track(makePool({ deadlineMs, budgetCapacityMs: 10_000, budgetRefillMsPerMinute: 0 }));
    await pool.parse('warm', 'html', q('background'));
    const err = await withEarlyTimers(() => pool.parse('hang', 'html', q('user:A')).catch((e) => e));
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect(pool.budgetLeft('user:A')).toBeLessThanOrEqual(10_000 - deadlineMs);
  });

  it('#734 a conversion that replies after the kill timer re-armed keeps its worker: the re-armed timer is cleared', async () => {
    // Ordered by the event loop, not by a timing window: the kill timer's FIRST fire is forced to 0 ms (libuv runs
    // expired timers before it polls for the worker's reply), so it re-arms for the ~1 s left long before the 50 ms
    // reply is read, and the reply then lands with that re-armed timer pending.
    const deadlineMs = 1_000;
    const { pool, spawned } = track(makePool({ deadlineMs, budgetCapacityMs: 10_000, budgetRefillMsPerMinute: 0 }));
    await pool.parse('warm', 'html', q('background'));
    const real = global.setTimeout;
    let forced = false;
    const armedAfter: number[] = [];
    const spy = jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (!forced && ms === deadlineMs) {
          forced = true; // the kill timer's first arm fires at once
          return real(fn, 0, ...args);
        }
        if (forced) armedAfter.push(ms ?? 0);
        return real(fn, ms, ...args);
      }) as typeof setTimeout);
    try {
      await expect(pool.parse('sleep:50', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: '' });
    } finally {
      spy.mockRestore();
    }
    expect(forced).toBe(true);
    // It did re-arm, for what was left of the deadline. Only the bounds a re-arm can have: a main-thread stall before
    // the forced 0 ms fire shrinks the remainder, and that is not what this spec tests (wiki-v2 #736).
    expect(armedAfter.some((ms) => ms > 0 && ms <= deadlineMs)).toBe(true);
    await new Promise((r) => setTimeout(r, deadlineMs + 100)); // a leftover re-armed timer would have fired by now
    expect(spawned.length).toBe(1); // never discarded and replaced
    await expect(pool.parse('after', 'html', q('background'))).resolves.toEqual({ type: 'doc', label: 'after' });
  });

  it('#734 a wall clock that steps backward neither postpones the kill nor undercharges it: the deadline is monotonic', async () => {
    // ADR 0031: the deadline is the one bound on the single worker. Date.now() steps back 3 s just after dispatch
    // (an NTP/chrony step); a kill decided on it would land at ~3.2 s and hold the worker for everyone that long.
    // The step is taken when the kill timer is armed, i.e. after dispatch by construction, never on a timing guess.
    // wiki-v2 #736: the pool's DEFAULT budget clock, with a slow refill (0.01 ms per ms: the few real ms of this spec
    // refill well under 1 ms), so a wall-clock step that reached the budget would show.
    const deadlineMs = 200;
    const { pool } = track(makePool({ deadlineMs, budgetCapacityMs: 10_000, budgetRefillMsPerMinute: 600 }));
    await pool.parse('warm', 'html', q('background'));
    const real = global.setTimeout;
    const spy = jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (ms === deadlineMs && wallStep === 0) wallStep -= 3_000; // `wallStep` steers this describe's Date.now spy
        return real(fn, ms, ...args);
      }) as typeof setTimeout);
    const started = performance.now();
    let err: unknown;
    try {
      err = await pool.parse('hang', 'html', q('user:A')).catch((e) => e);
    } finally {
      spy.mockRestore();
    }
    const took = performance.now() - started;
    expect(wallStep).toBe(-3_000); // the step happened, mid-conversion
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect(took).toBeGreaterThanOrEqual(deadlineMs);
    expect(took).toBeLessThan(deadlineMs + 1_500); // a postponed kill takes ≥ 3.2 s
    const before = pool.budgetLeft('user:A');
    expect(before).toBeLessThanOrEqual(10_000 - deadlineMs); // charged its full deadline
    // wiki-v2 #736: nor does the refill follow the wall clock. An hour's step forward refills nothing here (on the wall
    // clock it would refill 36 s, the whole bucket); the 3 s step back above held back nothing either.
    wallStep += 3_600_000;
    expect(pool.budgetLeft('user:A') - before).toBeLessThan(1);
  });

  it("wiki-v2 #736 a wall clock that steps backward does not lengthen a queued request's wait: admission is monotonic", async () => {
    // B queues behind A's 800 ms conversion with a 150 ms wait, and the wall clock steps back 3 s right after B fixed
    // its admission deadline (synchronously, before B's first await). On the wall clock B's wait would grow to ~3.15 s
    // and B would be served once A is done; on the monotonic clock it is refused at its 150 ms, as with no step.
    const { pool } = track(makePool({ waitMs: 150, deadlineMs: 5_000 }));
    await pool.parse('warm', 'html', q('background'));
    const a = pool.parse('sleep:800', 'html', q('user:A'));
    await new Promise((r) => setTimeout(r, 20)); // A holds the worker
    const b = pool.parse('b', 'html', q('user:B')).catch((e) => e);
    wallStep -= 3_000;
    // Refused, never served: being served would mean it outwaited A's 800 ms on a 150 ms wait.
    await expect(b).resolves.toBeInstanceOf(ContentParseBusyException);
    await expect(a).resolves.toMatchObject({ type: 'doc' });
  });

  it('an ordinary conversion is charged its wall time; exempt keys are never charged', async () => {
    const { pool } = track(
      makePool({ budgetCapacityMs: 10_000, budgetRefillMsPerMinute: 0 }),
    );
    await pool.parse('sleep:120', 'html', q('user:A'));
    expect(pool.budgetLeft('user:A')).toBeLessThanOrEqual(10_000 - 120);
    await pool.parse('sleep:120', 'html', q('background'));
    await pool.parse('sleep:120', 'html', q('batch:file-task:1'));
    expect(pool.budgetLeft('background')).toBe(10_000);
    expect(pool.budgetLeft('batch:file-task:1')).toBe(10_000);
    expect(
      isBudgetExempt('background') &&
        isBudgetExempt('batch:x') &&
        !isBudgetExempt('user:1'),
    ).toBe(true);
  });

  it('once over budget the abuser is refused at once with 429 conversion_budget_exhausted + Retry-After; another principal is admitted at once (no 503)', async () => {
    // 60 s a minute = 1 worker-ms per ms, so the debt of one ~200 ms kill + reload is a sub-second refill.
    const { pool, spawned } = track(
      makePool({
        deadlineMs: 200,
        waitMs: 400,
        budgetCapacityMs: 100,
        budgetRefillMsPerMinute: 60_000,
      }),
    );
    await pool.parse('warm', 'html', q('background'));
    await spend(pool, spawned);
    expect(pool.budgetLeft('user:A')).toBeLessThanOrEqual(0);

    const started = Date.now();
    const err = await pool.parse('sleep:10', 'html', q('user:A')).catch((e) => e);
    expect(Date.now() - started).toBeLessThan(100); // refused before it queues, never after a wait
    expect(err).toBeInstanceOf(ConversionBudgetExhaustedException);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({
      code: 'conversion_budget_exhausted',
    });
    expect(err.getResponse().message).toMatch(
      /^this account is using the content converter heavily; retry in \d+ s$/,
    );
    expect(err.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(isContentParseRefusal(err)).toBe(true); // importers pass it on as is

    // B was never charged for A's use: admitted and served straight away.
    await expect(pool.parse('b', 'html', q('user:B'))).resolves.toEqual({
      type: 'doc',
      label: 'b',
    });
  });

  it('Retry-After is the whole seconds until the bucket is positive again, at least 1', async () => {
    const { pool, spawned } = track(
      makePool({
        deadlineMs: 200,
        budgetCapacityMs: 100,
        budgetRefillMsPerMinute: 6_000,
      }), // 0.1 worker-ms per ms
    );
    await pool.parse('warm', 'html', q('background'));
    await spend(pool, spawned);
    const debt = -pool.budgetLeft('user:A');
    const err = await pool.parse('x', 'html', q('user:A')).catch((e) => e);
    expect(err).toBeInstanceOf(ConversionBudgetExhaustedException);
    // debt / 0.1 per ms → ms, rounded up to seconds (a few ms of real time may have refilled meanwhile).
    const expected = Math.ceil((debt * 10 + 1) / 1000);
    expect(err.retryAfterSeconds).toBeLessThanOrEqual(expected);
    expect(err.retryAfterSeconds).toBeGreaterThanOrEqual(
      Math.max(1, expected - 1),
    );
  });

  it('the refill restores admission', async () => {
    const { pool, spawned } = track(
      makePool(
        {
          deadlineMs: 200,
          budgetCapacityMs: 100,
          budgetRefillMsPerMinute: 6_000,
        },
        'normal',
        budgetClock,
      ),
    );
    await pool.parse('warm', 'html', q('background'));
    await spend(pool, spawned);
    const err = await pool.parse('x', 'html', q('user:A')).catch((e) => e);
    expect(err).toBeInstanceOf(ConversionBudgetExhaustedException);
    ahead += err.retryAfterSeconds * 1000; // the time it was told to wait, on the budget's clock
    await expect(pool.parse('again', 'html', q('user:A'))).resolves.toEqual({
      type: 'doc',
      label: 'again',
    });
  });

  it('a batch caller (the zip import) waits for the refill within its batch wait instead of failing', async () => {
    const { pool, spawned } = track(
      makePool({
        deadlineMs: 200,
        budgetCapacityMs: 100,
        budgetRefillMsPerMinute: 60_000,
      }),
    );
    await pool.parse('warm', 'html', q('background'));
    await spend(pool, spawned);
    expect(pool.budgetLeft('user:A')).toBeLessThanOrEqual(0);
    // Interactive: refused. Batch, same key, a wait longer than the refill: served once the bucket is positive.
    await expect(pool.parse('x', 'html', q('user:A'))).rejects.toBeInstanceOf(
      ConversionBudgetExhaustedException,
    );
    await expect(
      pool.toHtml('imported', bq('user:A', 5_000)),
    ).resolves.toBe('<p>imported</p>');
  });

  it('a batch is gated once: admitted on its first conversion, its later ones are charged but never wait or fail', async () => {
    // A zip import converts thousands of pages in one batch: a budget wait per page would stall it for minutes.
    // #716 I8: deterministic — no refill (exact charges) and a deadline far past every fixture sleep, so the CI
    // runner's timer stalls cannot turn a fixture sleep into a deadline kill.
    // wiki-v2 #736: budgets and sleeps are scaled ×10 so the slack below is 1.3 s.
    const { pool } = track(makePool({ deadlineMs: 20_000, budgetCapacityMs: 2_000, budgetRefillMsPerMinute: 0 }));
    await pool.parse('warm', 'html', q('background'));
    const turn = batchConversion('file-task:1', 'A').budgetTurn;
    expect(turn).toEqual({ admitted: false, overdraftMs: 0 });
    await expect(pool.toHtml('first', bq('user:A', 5_000, turn))).resolves.toBe('<p>first</p>');
    expect(turn.admitted).toBe(true);
    // The same batch spends the human's bucket below zero: charged, never gated.
    // #734: 2.1 s: below zero by at least 100 ms (a fixture sleep never ends early by the
    // pool's clock), and 1.3 s of slack before the next charge reaches the floor (4 s - 2.1 s - 0.6 s).
    await pool.toHtml('sleep:2100:spend', bq('user:A', 5_000, turn));
    const left = pool.budgetLeft('user:A');
    expect(left).toBeLessThan(0);
    expect(left - 600).toBeGreaterThan(-2_000); // above the floor even after the next charge, so it is visible in full
    // The same batch: converted at once, and charged (a 600 ms fixture sleep is at least 600 ms of worker time: the
    // fixture's sleep never ends early by the pool's clock, #734).
    await expect(pool.toHtml('sleep:600:second', bq('user:A', 5_000, turn))).resolves.toEqual({
      type: 'doc',
      label: 'second',
    });
    expect(pool.budgetLeft('user:A')).toBeLessThanOrEqual(left - 600);
    // Controls: a new batch (a second import) by the same human is gated again, and so is an interactive write.
    await expect(
      pool.toHtml('next import', bq('user:A', 5_000, batchConversion('file-task:2', 'A').budgetTurn)),
    ).rejects.toBeInstanceOf(ConversionBudgetExhaustedException);
    await expect(pool.parse('x', 'html', q('user:A'))).rejects.toBeInstanceOf(ConversionBudgetExhaustedException);
  }, 30_000);

  it('debt is floored at -capacity: a large admitted batch locks its human out for at most one full refill', async () => {
    // #716 I8: a deadline 33× the sleeps (a short one can be killed by a stalled CI timer), no refill, and an EXACT
    // expectation.
    const { pool } = track(makePool({ deadlineMs: 5_000, budgetCapacityMs: 100, budgetRefillMsPerMinute: 0 }));
    await pool.parse('warm', 'html', q('background'));
    const turn = batchConversion('file-task:1', 'A').budgetTurn;
    await expect(pool.toHtml('first', bq('user:A', 5_000, turn))).resolves.toBe('<p>first</p>');
    for (let i = 0; i < 3; i++) {
      await pool.toHtml(`sleep:150:p${i}`, bq('user:A', 5_000, turn)); // ungated, charged: ≥ 450 ms in all
    }
    // Without the floor the debt would be ≤ -350 ms; with it, exactly -capacity.
    expect(pool.budgetLeft('user:A')).toBe(-100);
  });

  it('#716 I3: an admitted batch overdrawn past batchOverdraftMs is refused 429 before any more work', async () => {
    // wiki-v2 #736: capacity, overdraft limit and sleeps are scaled so `a`'s slack before the floor is ~1 s. The
    // deadline stays far past every sleep.
    const { pool } = track(
      makePool({ deadlineMs: 20_000, budgetCapacityMs: 1_000, budgetRefillMsPerMinute: 0, batchOverdraftMs: 1_000 }),
    );
    await pool.parse('warm', 'html', q('background'));
    const turn = batchConversion('file-task:1', 'A').budgetTurn;
    await pool.toHtml('first', bq('user:A', 5_000, turn));
    // #734: 1 s + 2.5 s, never two equal sleeps (those put the overdraft exactly on the limit when the conversions
    // measure exactly their sleeps). The fixture's sleeps never end early by the pool's clock, so the overdraft is
    // ≥ 1.5 s; and `a` leaves ~1 s of slack before the floor for a late timer.
    await pool.toHtml('sleep:1000:a', bq('user:A', 5_000, turn)); // to about 0: on the books, no overdraft yet
    expect(turn.overdraftMs).toBe(0);
    await pool.toHtml('sleep:2500:b', bq('user:A', 5_000, turn)); // past the floor by ≥ 1.5 s: the overdraft
    expect(turn.overdraftMs).toBeGreaterThan(1_000);
    const started = Date.now();
    const err = await pool.toHtml('sleep:2000:never', bq('user:A', 5_000, turn)).catch((e) => e);
    expect(err).toBeInstanceOf(ConversionBudgetExhaustedException);
    expect(Date.now() - started).toBeLessThan(1_000); // refused up front: the 2 s conversion never ran
    expect(pool.budgetLeft('user:A')).toBe(-1_000); // and nothing more was charged
  }, 30_000);

  it('a batch caller whose wait cannot cover the refill fails with the same 429', async () => {
    const { pool, spawned } = track(
      makePool({
        deadlineMs: 200,
        budgetCapacityMs: 100,
        budgetRefillMsPerMinute: 600,
      }), // 0.01 worker-ms per ms
    );
    await pool.parse('warm', 'html', q('background'));
    await spend(pool, spawned);
    const started = Date.now();
    const err = await pool
      .toHtml('imported', bq('user:A', 1_000))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConversionBudgetExhaustedException);
    expect(Date.now() - started).toBeLessThan(200); // decided up front, not after waiting out its batch wait
    expect(batchConversion('file-task:1', 'U').batch).toBe(true); // the zip import is a batch caller
    expect(requestQueue().batch).toBeUndefined(); // a request is not
    // #716 M9: a batch queue without its turn does not compile (it would be gated on every conversion).
    // @ts-expect-error — `budgetTurn` is required on a batch queue
    const bad: ConversionQueue = { principal: 'user:A', waitMs: 1, batch: true };
    expect(bad.batch).toBe(true);
  });

  it('idle keys do not accumulate: a bucket that has refilled is dropped (on read, and by the periodic sweep)', async () => {
    const { pool } = track(
      makePool({ budgetCapacityMs: 1_000, budgetRefillMsPerMinute: 60_000 }, 'normal', budgetClock),
    );
    for (let i = 0; i < 20; i++)
      await pool.parse('sleep:5', 'html', q(`user:P${i}`));
    expect(pool.budgetKeys).toBe(20);
    ahead += 61_000; // every bucket is full again, and the sweep is due
    await pool.parse('trigger', 'html', q('background')); // exempt: sweeps, charges nothing
    expect(pool.budgetKeys).toBe(0);
    // A full bucket read directly is dropped too.
    await pool.parse('sleep:5', 'html', q('user:Q'));
    expect(pool.budgetKeys).toBe(1);
    ahead += 2_000;
    expect(pool.budgetLeft('user:Q')).toBe(1_000);
    expect(pool.budgetKeys).toBe(0);
  });
});

describe('#716 M8/I6 the admission keys', () => {
  afterEach(() => jest.restoreAllMocks());

  it('M8: a request actor converts under userConversionKey, whatever its actorType says', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ClsServiceManager } = require('nestjs-cls');
    jest
      .spyOn(ClsServiceManager, 'getClsService')
      .mockReturnValue({ get: () => ({ actorType: 'api_key', actorId: 'U' }) } as never);
    expect(requestQueue().principal).toBe(userConversionKey('U'));
  });

  it('I6: an east-west human converts as their Docmost user, else their platform identity — never `background`', async () => {
    expect(humanConversionKey('U', 'I')).toBe('user:U'); // a provisioned human keeps their one key
    expect(humanConversionKey(undefined, 'I')).toBe(identityConversionKey('I'));
    expect(identityConversionKey('I')).toBe('identity:I');
    expect(humanConversionKey(null, null)).toBeUndefined();
    expect(isBudgetExempt(identityConversionKey('I'))).toBe(false); // their own bucket
    const named = await convertOnBehalfOf(humanConversionKey(undefined, 'I'), async () => requestQueue());
    expect(named.principal).toBe('identity:I');
  });

  it('budgetKey: admitted and charged under its own key, while the turn stays the principal', async () => {
    const { pool } = track(makePool({ budgetCapacityMs: 10_000, budgetRefillMsPerMinute: 0 }));
    await pool.parse('sleep:50', 'html', { principal: 'user:A', budgetKey: 'user:A:export' });
    expect(pool.budgetLeft('user:A')).toBe(10_000);
    expect(pool.budgetLeft('user:A:export')).toBeLessThanOrEqual(10_000 - 50);
  });
});

/**
 * #716 small interactive inputs: one worker (a second breaks the §27 memory budget), so fairness is a priority class.
 * Fixture inputs are classed by their byte length: `smallInputBytes: 12` makes 'sleep:20:s' (10 bytes) small and
 * anything padded past 12 bytes large.
 */
describe('#716 small interactive conversions', () => {
  const LARGE = (ms: number, tag: string) => `sleep:${ms}:${tag}-${'x'.repeat(16)}`;
  const SMALL = (ms: number, tag: string) => `sleep:${ms}:${tag}`;

  it('the production class: ≤ 32 KiB, priority only (no deadline or wait of its own), aging 3 s within a wait', () => {
    const { smallInputBytes, smallAgingMs, deadlineMs, waitMs, reloadCreditMs } = CONTENT_PARSE_LIMITS;
    expect(smallInputBytes).toBe(32 * 1024);
    expect(smallAgingMs).toBe(3_000);
    // #716: a small input keeps the normal bounds (a 3 s small deadline answers a 3.3 s 17 KB edit 422).
    expect(CONTENT_PARSE_LIMITS).not.toHaveProperty('smallDeadlineMs');
    expect(CONTENT_PARSE_LIMITS).not.toHaveProperty('smallWaitMs');
    // Worst case, small or large: wait + a credited reload + the deadline stays inside the 20 s relay.
    expect(waitMs + reloadCreditMs + deadlineMs).toBeLessThan(20_000);
    // An aged large waiter + one small conversion of up to 4 s + lag still fits its own wait (reloads credited).
    expect(smallAgingMs + 4_000 + 1_000).toBeLessThanOrEqual(waitMs);
    // #731: a small write waits out at most one large conversion (≤ the deadline + lag), its reload credited.
    expect(deadlineMs + 1_000).toBeLessThanOrEqual(waitMs);
  });

  it('a small write is served ahead of a large one that queued before it', async () => {
    const { pool } = track(makePool({ smallInputBytes: 12, smallAgingMs: 2_000, deadlineMs: 5_000, waitMs: 5_000 }));
    const order: string[] = [];
    const running = pool.parse(LARGE(200, 'l1'), 'html', q('user:L1')).then(() => order.push('l1'));
    await new Promise((r) => setTimeout(r, 20)); // l1 holds the worker
    const l2 = pool.parse(LARGE(20, 'l2'), 'html', q('user:L2')).then(() => order.push('l2'));
    const s = pool.parse(SMALL(20, 's'), 'html', q('user:S')).then(() => order.push('s'));
    await Promise.all([running, l2, s]);
    expect(order).toEqual(['l1', 's', 'l2']);
  });

  it('aging: a large waiter that has waited smallAgingMs goes before a small one queued behind a SMALL conversion', async () => {
    const { pool } = track(makePool({ smallInputBytes: 12, smallAgingMs: 50, deadlineMs: 5_000, waitMs: 5_000 }));
    const order: string[] = [];
    const running = pool.parse(SMALL(400, 's0'), 'html', q('user:S0')).then(() => order.push('s0'));
    await new Promise((r) => setTimeout(r, 20));
    const l2 = pool.parse(LARGE(20, 'l2'), 'html', q('user:L2')).then(() => order.push('l2'));
    const s = pool.parse(SMALL(20, 's'), 'html', q('user:S')).then(() => order.push('s'));
    await Promise.all([running, l2, s]);
    expect(order).toEqual(['s0', 'l2', 's']); // l2 waited ~380 ms ≥ 50 ms when s0 finished
  });

  it('#731: a small write that waited out a LARGE conversion goes before an aged large waiter', async () => {
    const { pool } = track(makePool({ smallInputBytes: 12, smallAgingMs: 50, deadlineMs: 5_000, waitMs: 5_000 }));
    const order: string[] = [];
    const running = pool.parse(LARGE(400, 'l1'), 'html', q('user:L1')).then(() => order.push('l1'));
    await new Promise((r) => setTimeout(r, 20));
    const l2 = pool.parse(LARGE(20, 'l2'), 'html', q('user:L2')).then(() => order.push('l2'));
    const s = pool.parse(SMALL(20, 's'), 'html', q('user:S')).then(() => order.push('s'));
    await Promise.all([running, l2, s]);
    expect(order).toEqual(['l1', 's', 'l2']); // l2 had aged (~380 ms ≥ 50 ms), but s had waited out l1's whole turn
  });

  it('#731 the A1 trace: behind a killed conversion and an aged large one, a small write is served after the reload', async () => {
    // i2-M-r1 18:14:43–51: the abuser killed at the deadline, the reload, then an aged large conversion (the next
    // abuser's, killed at the deadline too) granted ahead of the small write, which gave up after its 8 s wait. Scaled:
    // deadline 400, wait 600, reload ~200 (credited up to 1 s). Without the #731 rule the small write here is a 503.
    // wiki-v2 issue 1032: the reload is a process spawn (bash + node, ~100-300 ms more on a loaded runner) plus the
    // fixture's 200 ms, so the credit covers it whole: what this pins is the order, not the credit cap (specs above).
    const { pool, spawned } = track(
      makePool(
        { smallInputBytes: 12, smallAgingMs: 50, deadlineMs: 400, waitMs: 600, reloadCreditMs: 1_000 },
        ['normal', 'slow-ready:200'],
      ),
    );
    await pool.parse('warm', 'html', q('user:A1'));
    const abuser1 = pool.parse(`hang:${'x'.repeat(16)}`, 'html', q('user:A1')).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20));
    const abuser2 = pool.parse(`hang:${'y'.repeat(16)}`, 'html', q('user:A2')).catch((e) => e); // aged by the kill
    await new Promise((r) => setTimeout(r, 10));
    await expect(pool.parse(SMALL(20, 's'), 'html', q('user:S'))).resolves.toMatchObject({ type: 'doc', label: 's' });
    expect(spawned.length).toBe(2); // served after the first reload, before abuser2's conversion killed a second worker
    await expect(abuser1).resolves.toBeInstanceOf(ContentTooComplexException);
    await expect(abuser2).resolves.toBeInstanceOf(ContentTooComplexException);
  });

  it('a batch conversion is never small, however short its input', async () => {
    const { pool } = track(makePool({ smallInputBytes: 12, smallAgingMs: 2_000, deadlineMs: 5_000, waitMs: 5_000 }));
    const order: string[] = [];
    const running = pool.parse(LARGE(200, 'l1'), 'html', q('user:L1')).then(() => order.push('l1'));
    await new Promise((r) => setTimeout(r, 20));
    const b = pool.toHtml(SMALL(20, 'b'), bq('user:B', 5_000)).then(() => order.push('b'));
    const s = pool.parse(SMALL(20, 's'), 'html', q('user:S')).then(() => order.push('s'));
    await Promise.all([running, b, s]);
    expect(order).toEqual(['l1', 's', 'b']);
  });

  it('a small conversion slower than the aging bound but under the deadline succeeds (no deadline of its own)', async () => {
    const { pool } = track(makePool({ smallInputBytes: 12, smallAgingMs: 100, deadlineMs: 2_000 }));
    await expect(pool.parse(SMALL(400, 's'), 'html', q('user:S'))).resolves.toMatchObject({ type: 'doc' });
    // …and past the shared deadline it is 422 like any other conversion.
    const started = Date.now();
    await expect(pool.parse('hang', 'html', q('user:S'))).rejects.toBeInstanceOf(ContentTooComplexException);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
  });

  it('the #716 load case at production bounds: a small input taking 3.3 s converts (it was a 422 at a 3 s deadline)', async () => {
    const { smallInputBytes, smallAgingMs, deadlineMs, waitMs } = CONTENT_PARSE_LIMITS;
    const { pool } = track(makePool({ smallInputBytes, smallAgingMs, deadlineMs, waitMs }));
    await expect(pool.parse(SMALL(3_300, 's17k'), 'html', q('user:S'))).resolves.toMatchObject({ type: 'doc' });
  }, 10_000);

  it('a deadline kill logs how late the main-thread timer fired (lateMs: the event loop\'s lag at that moment)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Logger } = require('@nestjs/common');
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { pool } = track(makePool({ deadlineMs: 150 }));
      await expect(pool.parse('hang', 'html', q('user:S'))).rejects.toBeInstanceOf(ContentTooComplexException);
      const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.startsWith('CONTENT_PARSE_TOO_COMPLEX'));
      expect(line).toMatch(/^CONTENT_PARSE_TOO_COMPLEX reason=deadline lateMs=-?\d+ principal=user:S format=html bytes=4 /);
    } finally {
      warn.mockRestore();
    }
  });

  it('a small conversion waits no longer than a large one (the same waitMs: past it, 503)', async () => {
    const { pool } = track(makePool({ smallInputBytes: 12, smallAgingMs: 100, deadlineMs: 5_000, waitMs: 150 }));
    const running = pool.parse(LARGE(500, 'l1'), 'html', q('user:L1'));
    await new Promise((r) => setTimeout(r, 20));
    await expect(pool.parse(LARGE(10, 'l2'), 'html', q('user:L2'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await expect(pool.parse(SMALL(10, 's'), 'html', q('user:S'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await running;
  });

  it('the reload is counted inside the wait: the worker is handed on only once the replacement is ready', async () => {
    const { pool, spawned } = track(
      makePool({ smallInputBytes: 12, smallAgingMs: 100, deadlineMs: 100, waitMs: 300 }, ['normal', 'slow-ready:800']),
    );
    await pool.parse('warm', 'html', q('user:A'));
    const killed = pool.parse('hang', 'html', q('user:A')).catch((e) => e); // killed at the 100 ms deadline
    await until(() => spawned.length === 2); // the replacement is loading (800 ms > the 300 ms wait)
    const err = await pool.parse(SMALL(10, 's'), 'html', q('user:S')).catch((e) => e);
    expect(err).toBeInstanceOf(ContentParseBusyException); // the reload was spent inside its wait
    await expect(killed).resolves.toBeInstanceOf(ContentTooComplexException);
  });

  it('two small principals behind a killed conversion are both served within the wait (scaled bound)', async () => {
    // Bound: the running conversion + its reload + one small job per small principal ahead.
    const { pool, spawned } = track(
      makePool({ smallInputBytes: 12, smallAgingMs: 1_000, deadlineMs: 300, waitMs: 1_500 }, ['normal', 'slow-ready:300']),
    );
    await pool.parse('warm', 'html', q('user:A'));
    const killed = pool.parse(`hang:${'x'.repeat(16)}`, 'html', q('user:A')).catch((e) => e); // large: killed at 300 ms
    await new Promise((r) => setTimeout(r, 20));
    const s1 = pool.parse(SMALL(100, 's1'), 'html', q('user:S1'));
    const s2 = pool.parse(SMALL(100, 's2'), 'html', q('user:S2'));
    await expect(Promise.all([s1, s2])).resolves.toHaveLength(2);
    await expect(killed).resolves.toBeInstanceOf(ContentTooComplexException);
    expect(spawned.length).toBe(2);
  });
});

/**
 * wiki-v2 issue 1035: a zip import's conversions carry its deadline (`batchConversion(…, { signal })`). The deadline ends
 * a conversion's WAIT for its turn at once, with the deadline's own reason, and the abandoned conversion never runs
 * later; one already running is left to finish within the converter's own deadline (its result is discarded).
 */
describe('wiki-v2 #1035 a batch queue stops waiting at its signal', () => {
  it('the queue carries the signal; aborting it rejects a waiting conversion at once, and that conversion never runs', async () => {
    const controller = new AbortController();
    const zip = batchConversion('file-task:1', 'U', { signal: controller.signal });
    expect(zip.signal).toBe(controller.signal);
    expect(batchConversion('file-task:1', 'U').signal).toBeUndefined();

    const { pool } = track(makePool({ deadlineMs: 5_000, waitMs: 5_000 }));
    const ran: string[] = [];
    const run = (pool as any).run.bind(pool);
    jest.spyOn(pool as any, 'run').mockImplementation((req: any, ...rest: unknown[]) => {
      ran.push(req.content);
      return run(req, ...rest);
    });
    const busy = pool.parse('sleep:600:a', 'html', q('user:A'));
    await new Promise((r) => setTimeout(r, 30));
    const waiting = pool.parse('sleep:50:z', 'html', zip);
    await new Promise((r) => setTimeout(r, 50));
    const reason = new Error('deadline');
    const at = performance.now();
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    expect(performance.now() - at).toBeLessThan(100); // at once, not when the converter frees up
    await busy;
    await pool.parse('after', 'html', q('user:B'));
    expect(ran).toEqual(['sleep:600:a', 'after']); // the abandoned conversion was never handed to the converter
    // the importer's own turn was released: their next conversion is served
    await expect(pool.parse('next', 'html', q(userConversionKey('U')))).resolves.toEqual({ type: 'doc', label: 'next' });
  });

  it('a signal that already aborted refuses the conversion before it queues; one running when it aborts is not waited for', async () => {
    const { pool } = track(makePool({ deadlineMs: 5_000, waitMs: 5_000 }));
    const aborted = new AbortController();
    aborted.abort(new Error('spent'));
    await expect(pool.parse('x', 'html', batchConversion('t', 'U', { signal: aborted.signal }))).rejects.toThrow('spent');

    const controller = new AbortController();
    const running = pool.parse('sleep:400:r', 'html', batchConversion('t2', 'V', { signal: controller.signal }));
    await new Promise((r) => setTimeout(r, 100));
    const at = performance.now();
    controller.abort(new Error('deadline'));
    await expect(running).rejects.toThrow('deadline');
    expect(performance.now() - at).toBeLessThan(100);
    // the converter finishes it on its own (within its deadline) and serves the next conversion
    await expect(pool.parse('b', 'html', q('user:B'))).resolves.toEqual({ type: 'doc', label: 'b' });
  });
});
