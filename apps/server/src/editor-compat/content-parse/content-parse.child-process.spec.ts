/**
 * wiki-v2 issue 1032 — the converter as a child process: the hot spare, exit attribution (import class only: the
 * per-principal cooldown and a stopped batch; never for an outside SIGKILL or an unsent request), the import exit
 * breaker (distinct principals; wiki-v2 issue 1094: it fences the offenders, never everyone), the import lane and the
 * start backoff (wiki-v2 issue 1094), the data-cap canary's import fence, and the fairness bound under repeated import
 * exits. Against the scripted fixture child (`__fixtures__/scripted.child.cjs`) started through the
 * real launcher, so each failure mode is deterministic. No hot spare unless a case is about the spare (faster, and no
 * spare's load racing the case). The real child entry has its own spec (content-parse.child-process.real.spec.ts).
 * Gated (src/editor-compat).
 */
import type { ChildProcess } from 'node:child_process';
import { BadRequestException, InternalServerErrorException, Logger } from '@nestjs/common';
import {
  batchConversion,
  batchOverdraftFromEnv,
  CONTENT_PARSE_LIMITS,
  exitStrikesFromEnv,
  importBreakerPrincipalsFromEnv,
  ContentParseBusyException,
  ContentParsePool,
  ContentTooComplexException,
  ConversionBudget,
  ConversionBudgetExhaustedException,
  ConverterImportsUnavailableException,
  isContentParseRefusal,
  requestQueue,
  type BatchBudgetTurn,
  type ContentParseLimits,
  type ContentParsePoolOptions,
  type ConversionQueue,
} from './content-parse.service';
import { exitOf, fixtureSpawner } from './content-parse.testkit';
import { ownRetryAfterSec } from '../../authz/request-controls/retry-after.filter';

const LIMITS: ContentParseLimits = {
  deadlineMs: 300,
  waitMs: 3_000,
  memoryMb: 64,
  dataCapMb: 1536,
  spareChildren: 0,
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
  importBreakerPrincipals: 1_000_000,
  importBreakerWindowMs: 600_000,
};

const pools: ContentParsePool[] = [];
afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.close()));
  jest.restoreAllMocks();
});
const logs = { log: [] as string[], warn: [] as string[], error: [] as string[] };
beforeEach(() => {
  logs.log = [];
  logs.warn = [];
  logs.error = [];
  jest.spyOn(Logger.prototype, 'warn').mockImplementation((m: unknown) => void logs.warn.push(String(m)));
  jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => void logs.error.push(String(m)));
  jest.spyOn(Logger.prototype, 'log').mockImplementation((m: unknown) => void logs.log.push(String(m)));
  jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
});

const makePool = (
  limits: Partial<ContentParseLimits> = {},
  mode: string | string[] = 'normal',
  platform?: NodeJS.Platform,
  options: ContentParsePoolOptions = {},
) => {
  const { spawn, spawned } = fixtureSpawner(mode);
  const pool = new ContentParsePool({ ...LIMITS, ...limits }, spawn, undefined, { platform, ...options });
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

/** Each abnormal exit the INPUT causes, as the fixture produces it, and the answer its request gets. Attributed (imports). */
const ATTRIBUTABLE = [
  ['a deadline kill', 'hang', ContentTooComplexException, 'deadline'],
  ['a heap-limit exit', 'heap-limit', ContentTooComplexException, 'memory'],
  ['a data-cap abort (stderr signature)', 'abort-memory', ContentTooComplexException, 'memory'],
  ['an abnormal exit', 'exit', ContentParseBusyException, 'exit'],
] as const;
/** An ending from outside the child: a SIGKILL nobody here sent, no memory-limit signature. Never attributed. */
const OUTSIDE_KILL = ['a SIGKILL nobody here sent (no memory-limit signature)', 'sigkill-self', ContentParseBusyException, 'killed'] as const;
const DEATHS = [...ATTRIBUTABLE, OUTSIDE_KILL] as const;

/** The fixture children still running (with no spare: the active one). */
const running = (spawned: ChildProcess[]): ChildProcess[] => spawned.filter((p) => p.exitCode === null && p.signalCode === null);

describe('wiki-v2 issue 1032 the hot spare', () => {
  it('a spare is loaded beside the active child, and only one child converts', async () => {
    const { pool, spawned } = makePool({ spareChildren: 1 });
    await pool.parse('a', 'html', q('user:A'));
    await until(() => pool.readySpares === 1);
    expect(spawned).toHaveLength(2);
    await pool.parse('b', 'html', q('user:A'));
    expect(spawned).toHaveLength(2); // the active child is reused; the spare stays idle
  });

  it.each(DEATHS)('after %s the next request is answered by the promoted spare, with no load in between', async (_n, content, answer) => {
    // The third child (the spare's replacement) never finishes loading: anything that had to wait for a load would
    // time out (a 503 at waitMs); the request is answered only because the already-loaded spare took over at once.
    const { pool, spawned } = makePool({ deadlineMs: 300, spareChildren: 1 }, ['normal', 'normal', 'never-ready']);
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
    const { pool } = makePool({ deadlineMs: 300, waitMs: 600, spareChildren: 1 }, ['normal', 'normal', 'never-ready']);
    await pool.parse('warm', 'html', q('user:W'));
    await until(() => pool.readySpares === 1);
    const a = pool.parse('hang', 'html', q('user:A')).catch((e) => e);
    await until(() => pool.inflight?.principal === 'user:A'); // A holds the converter
    await expect(pool.parse('b', 'html', q('user:B'))).resolves.toEqual({ type: 'doc', label: 'b' });
    await expect(a).resolves.toBeInstanceOf(ContentTooComplexException);
  });

  it('the deadline kill is SIGKILL, the killed child is gone, and the exit is logged CONVERTER_CHILD_EXIT', async () => {
    const { pool, spawned } = makePool({ deadlineMs: 200, spareChildren: 1 });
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
    // only the hang waits for the deadline; filling the heap can take seconds on a slow, loaded runner
    const { pool } = makePool({ deadlineMs: content === 'hang' ? 300 : 15_000 });
    await pool.parse('warm', 'html', q('user:W'));
    await pool.parse(`${content}:SECRET-MARKER`, 'markdown', q('user:A')).catch(() => undefined);
    await until(() => logs.error.some((l) => l.startsWith('CONVERTER_CHILD_EXIT')));
    const line = logs.error.find((l) => l.startsWith('CONVERTER_CHILD_EXIT'));
    expect(line).toContain(`reason=${reason} op=to-json principal=user:A class=edit`);
    expect([...logs.error, ...logs.warn].join('\n')).not.toContain('SECRET-MARKER');
  }, 30_000);

  it('with no spare (spareChildren 0) a kill is followed by a load, as before wiki-v2 issue 1032', async () => {
    const { pool, spawned } = makePool({ spareChildren: 0 });
    await pool.parse('warm', 'html', q('user:W'));
    expect(spawned).toHaveLength(1);
    await expect(pool.parse('hang', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentTooComplexException);
    await expect(pool.parse('after', 'html', q('user:B'))).resolves.toMatchObject({ type: 'doc' });
    expect(spawned).toHaveLength(2);
  });
});

describe('wiki-v2 issue 1032 exit attribution (import class): strikes, then the per-principal cooldown', () => {
  it('production: the 3rd abnormal exit within 10 min starts a 10 min cooldown; the env knob is clamped to 1–20', () => {
    expect(CONTENT_PARSE_LIMITS.exitStrikes).toBe(3);
    expect(CONTENT_PARSE_LIMITS.exitCooldownMs).toBe(600_000);
    expect(exitStrikesFromEnv(undefined)).toBe(3);
    expect(exitStrikesFromEnv('junk')).toBe(3);
    expect(exitStrikesFromEnv('0')).toBe(1);
    expect(exitStrikesFromEnv('7.9')).toBe(7);
    expect(exitStrikesFromEnv('99')).toBe(20);
  });

  it.each(ATTRIBUTABLE)('%s: the first strikes answer exactly as before (no penalty); the 3rd refuses the principal\'s imports 429 + Retry-After for the cooldown; its edits and others are served', async (_n, content, answer) => {
    const { pool } = makePool({ exitCooldownMs: 60_000, exitStrikes: 3 });
    await pool.parse('warm', 'html', iq('user:A'));
    for (let strike = 1; strike <= 2; strike++) {
      // An honest oversized input dies the same way: the plain 422/503, and the principal is served right after.
      await expect(pool.parse(content, 'html', iq('user:A'))).rejects.toBeInstanceOf(answer);
      expect(pool.strikesOf('user:A')).toBe(strike);
      expect(pool.cooldownLeft('user:A')).toBe(0);
      await expect(pool.parse(`ok${strike}`, 'html', iq('user:A'))).resolves.toEqual({ type: 'doc', label: `ok${strike}` });
    }
    await expect(pool.parse(content, 'html', iq('user:A'))).rejects.toBeInstanceOf(answer); // the 3rd: still its answer
    const err = await pool.parse('again', 'html', iq('user:A')).catch((e) => e);
    expect(err).toBeInstanceOf(ConversionBudgetExhaustedException);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({ code: 'conversion_budget_exhausted' });
    expect(err.retryAfterSeconds).toBeGreaterThan(55);
    expect(err.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(isContentParseRefusal(err)).toBe(true);
    // Every import-class kind of the same human is refused (the zip import's batch, an import op)…
    await expect(pool.toHtml('x', bq('user:A', { admitted: false, overdraftMs: 0 }))).rejects.toBeInstanceOf(ConversionBudgetExhaustedException);
    await expect(pool.runChildOp('import-format', { script: 'x' }, q('user:A'))).rejects.toBeInstanceOf(ConversionBudgetExhaustedException);
    // …and that human's editing is never refused for it: an editor is never locked out by an exit.
    await expect(pool.parse('edit', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'edit' });
    await expect(pool.toHtml('md', q('user:A'))).resolves.toBe('<p>md</p>');
    await expect(pool.parse('b', 'html', iq('user:B'))).resolves.toEqual({ type: 'doc', label: 'b' });
    expect(logs.warn.filter((l) => l.startsWith('CONVERTER_EXIT_ATTRIBUTED principal=user:A class=import op=to-json')).map((l) => /strikes=(\S+) cooldownMs=(\d+)/.exec(l)?.slice(1).join(' '))).toEqual(['1/3 0', '2/3 0', '3/3 60000']);
  });

  it('strikes older than the window do not add up', async () => {
    const { pool } = makePool({ exitCooldownMs: 400, exitStrikes: 2 });
    await expect(pool.parse('exit', 'html', iq('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(pool.strikesOf('user:A')).toBe(1);
    await until(() => pool.strikesOf('user:A') === 0);
    await expect(pool.parse('exit', 'html', iq('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(pool.cooldownLeft('user:A')).toBe(0); // one strike in the window, not two
    await expect(pool.parse('ok', 'html', iq('user:A'))).resolves.toEqual({ type: 'doc', label: 'ok' });
  });

  it('the cooldown ends: the principal is served again', async () => {
    const { pool } = makePool({ exitCooldownMs: 400, exitStrikes: 1 });
    await expect(pool.parse('exit', 'html', iq('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await expect(pool.parse('x', 'html', iq('user:A'))).rejects.toBeInstanceOf(ConversionBudgetExhaustedException);
    await until(() => pool.cooldownLeft('user:A') === 0);
    await expect(pool.parse('x', 'html', iq('user:A'))).resolves.toEqual({ type: 'doc', label: 'x' });
  });

  it("a conversion already waiting for its principal's turn is refused once that principal's running op ends the child", async () => {
    const { pool } = makePool({ exitCooldownMs: 60_000, exitStrikes: 1, deadlineMs: 300 });
    await pool.parse('warm', 'html', q('user:W'));
    const first = pool.parse('hang', 'html', iq('user:A')).catch((e) => e);
    const second = pool.parse('sleep:1:second', 'html', iq('user:A')).catch((e) => e); // waits for A's own turn
    await expect(first).resolves.toBeInstanceOf(ContentTooComplexException);
    await expect(second).resolves.toBeInstanceOf(ConversionBudgetExhaustedException);
  });

  it('a successful or refused (422/400) conversion is not an abnormal exit: no cooldown', async () => {
    const { pool } = makePool({ exitCooldownMs: 60_000, exitStrikes: 1 });
    await expect(pool.parse('too-complex', 'html', iq('user:A'))).rejects.toBeInstanceOf(ContentTooComplexException);
    await expect(pool.parse('invalid', 'html', iq('user:A'))).rejects.toBeInstanceOf(BadRequestException);
    await expect(pool.parse('ok', 'html', iq('user:A'))).resolves.toEqual({ type: 'doc', label: 'ok' });
    expect(pool.strikesOf('user:A')).toBe(0);
    expect(pool.cooldownLeft('user:A')).toBe(0);
  });

  it('wiki-v2 issue 1105: import-class work under the shared `background` key is refused 500 before it runs; its edits are served', async () => {
    const { pool, spawned } = makePool({ exitCooldownMs: 60_000, exitStrikes: 1 });
    for (const run of [
      () => pool.parse('ok', 'html', iq('background')),
      () => pool.runChildOp('import-format', { script: 'ok' }, q('background')),
      () => pool.parsePage('ok', 'html', q('background'), {}),
      () => pool.toHtml('ok', bq('background', { admitted: false, overdraftMs: 0 })),
    ]) {
      const err = await run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InternalServerErrorException);
      expect(isContentParseRefusal(err)).toBe(false);
    }
    expect(spawned).toHaveLength(0); // refused at the gate: nothing reached a converter
    expect(logs.error.filter((l) => l.startsWith('CONVERTER_IMPORT_UNATTRIBUTED principal=background'))).toHaveLength(4);
    await expect(pool.parse('edit', 'html', q('background'))).resolves.toEqual({ type: 'doc', label: 'edit' });
    // A zip import nobody started keeps its own key, and is struck like any principal.
    await expect(pool.toHtml('exit', bq('batch:t1', { admitted: false, overdraftMs: 0 }))).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(pool.cooldownLeft('batch:t1')).toBeGreaterThan(0);
  });

  it.each(ATTRIBUTABLE)('%s of an EDIT is never a strike: the editor is never cooled down, nor counted by the import breaker', async (_n, content, answer) => {
    const { pool } = makePool({ exitCooldownMs: 60_000, exitStrikes: 1, importBreakerPrincipals: 1 });
    for (let i = 0; i < 3; i++) {
      await expect(pool.parse(content, 'html', q('user:E'))).rejects.toBeInstanceOf(answer); // the plain answer, every time
      expect(pool.strikesOf('user:E')).toBe(0);
      expect(pool.cooldownLeft('user:E')).toBe(0);
      await expect(pool.parse(`ok${i}`, 'html', q('user:E'))).resolves.toEqual({ type: 'doc', label: `ok${i}` });
    }
    expect(pool.importExitPrincipals).toBe(0);
    expect(pool.importBreakerWaitMs()).toBe(0);
    await expect(pool.parse('imp', 'html', iq('user:E'))).resolves.toEqual({ type: 'doc', label: 'imp' }); // its imports too
    expect(logs.warn.filter((l) => l.startsWith('CONVERTER_EXIT_ATTRIBUTED'))).toEqual([]);
  });
});

describe('wiki-v2 issue 1032 a zip export is a batch but EDIT class', () => {
  // export-conversion.ts builds it this way: the batch turn of batchConversion, class edit.
  const exportQueue = (principal: string, budgetTurn: BatchBudgetTurn): ConversionQueue => ({ ...bq(principal, budgetTurn), class: 'edit' });

  it.each(ATTRIBUTABLE)('%s while serializing a stored page: the plain answer, no strike, no breaker entry, the export carries on', async (_n, content, answer) => {
    const { pool } = makePool({ exitCooldownMs: 60_000, exitStrikes: 1, importBreakerPrincipals: 1 });
    for (const who of ['user:X1', 'user:X2', 'user:X3']) {
      const turn: BatchBudgetTurn = { admitted: false, overdraftMs: 0 };
      await expect(pool.serialize({ script: content }, 'html', exportQueue(who, turn))).rejects.toBeInstanceOf(answer);
      expect(pool.strikesOf(who)).toBe(0);
      expect(pool.cooldownLeft(who)).toBe(0);
      // the same export's next page is served (no batch stop)
      await expect(pool.serialize({ script: 'sleep:1:next' }, 'html', exportQueue(who, turn))).resolves.toBe('serialized:next');
    }
    expect(pool.importExitPrincipals).toBe(0);
    expect(pool.importBreakerWaitMs()).toBe(0);
    await expect(pool.parse('imp', 'html', iq('user:I'))).resolves.toEqual({ type: 'doc', label: 'imp' }); // imports stay open
    expect(logs.warn.filter((l) => l.startsWith('CONVERTER_EXIT_ATTRIBUTED'))).toEqual([]);
  });
});

describe('wiki-v2 issue 1032 endings that are not the input\'s doing are never attributed (503, no strike, no breaker)', () => {
  const STRICT = { exitCooldownMs: 60_000, exitStrikes: 1, importBreakerPrincipals: 1 } as const;
  const unattributed = (pool: ContentParsePool, principal: string) => {
    expect(pool.strikesOf(principal)).toBe(0);
    expect(pool.cooldownLeft(principal)).toBe(0);
    expect(pool.importExitPrincipals).toBe(0);
    expect(pool.importBreakerWaitMs()).toBe(0);
    expect(logs.warn.filter((l) => l.startsWith('CONVERTER_EXIT_ATTRIBUTED'))).toEqual([]);
  };

  it('a SIGKILL the child sent itself (no memory-limit signature): 503 every time, never 422 or 429', async () => {
    const { pool } = makePool(STRICT);
    const turn: BatchBudgetTurn = { admitted: false, overdraftMs: 0 };
    for (let i = 0; i < 3; i++) {
      await expect(pool.parse('sigkill-self', 'html', iq('user:K'))).rejects.toBeInstanceOf(ContentParseBusyException);
    }
    await expect(pool.toHtml('sigkill-self', bq('user:K', turn))).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(turn.exited).toBeUndefined(); // the batch is not stopped for it
    unattributed(pool, 'user:K');
    await expect(pool.parse('ok', 'html', iq('user:K'))).resolves.toEqual({ type: 'doc', label: 'ok' });
    await until(() => logs.error.some((l) => l.startsWith('CONVERTER_CHILD_EXIT reason=killed')));
    expect(logs.error.filter((l) => l.startsWith('CONTENT_PARSE_WORKER_CRASHED reason=killed'))).toHaveLength(4);
  });

  it('a SIGKILL from outside the engine while an import op runs: 503, not attributed', async () => {
    const { pool, spawned } = makePool(STRICT);
    await pool.parse('warm', 'html', q('user:W'));
    const pending = pool.parse('sleep:10000:never', 'html', iq('user:K')).catch((e) => e);
    await until(() => pool.inflight?.principal === 'user:K');
    const alive = running(spawned);
    expect(alive).toHaveLength(1);
    alive[0].kill('SIGKILL');
    await expect(pending).resolves.toBeInstanceOf(ContentParseBusyException);
    unattributed(pool, 'user:K');
    await expect(pool.parse('ok', 'html', iq('user:K'))).resolves.toEqual({ type: 'doc', label: 'ok' });
  });

  it('a request the channel refused (it never reached the child): 503, not attributed; the next one gets a new child', async () => {
    const { pool, spawned } = makePool(STRICT);
    await pool.parse('warm', 'html', q('user:W'));
    const turn: BatchBudgetTurn = { admitted: false, overdraftMs: 0 };
    // The channel is closed before the request is sent; the child has not exited yet (it exits on disconnect, later).
    spawned[0].disconnect();
    await expect(pool.toHtml('page', bq('user:U', turn))).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(turn.exited).toBeUndefined();
    unattributed(pool, 'user:U');
    expect(logs.error.some((l) => l.startsWith('CONTENT_PARSE_WORKER_CRASHED reason=unsent principal=user:U'))).toBe(true);
    await expect(pool.parse('ok', 'html', iq('user:U'))).resolves.toEqual({ type: 'doc', label: 'ok' });
    expect(spawned).toHaveLength(2);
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

describe('wiki-v2 issue 1094 the import exit breaker fences the offenders, never everyone (distinct principals)', () => {
  /** End the child with an import-class op of each principal named. */
  const importExits = async (pool: ContentParsePool, ...principals: string[]) => {
    for (const principal of principals) {
      await expect(pool.parse('exit', 'html', iq(principal))).rejects.toBeInstanceOf(ContentParseBusyException);
    }
  };
  /** `principal`'s next import is refused with the exit cooldown (429 + Retry-After, the #1055 words). */
  const expectFenced = async (pool: ContentParsePool, principal: string, retryAfterAbove = 55) => {
    const err = await pool.parse('x', 'html', iq(principal)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConversionBudgetExhaustedException);
    const refusal = err as ConversionBudgetExhaustedException;
    expect(refusal.getStatus()).toBe(429);
    expect(refusal.getResponse()).toMatchObject({ code: 'conversion_budget_exhausted' });
    expect(refusal.retryAfterSeconds).toBeGreaterThan(retryAfterAbove);
    expect(refusal.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect((refusal.getResponse() as { message: string }).message).toBe(
      `an earlier conversion from this account stopped the content converter; retry in ${refusal.retryAfterSeconds} s`,
    );
    expect(isContentParseRefusal(err)).toBe(true);
  };
  const imports = async (pool: ContentParsePool, principal: string, label = 'ok') => {
    await expect(pool.parse(label, 'html', iq(principal))).resolves.toEqual({ type: 'doc', label });
  };
  /** The principals fenced by the breaker, in order (one CONVERTER_IMPORT_BREAKER_OPEN line each). */
  const openLines = () =>
    logs.warn.filter((l) => l.startsWith('CONVERTER_IMPORT_BREAKER_OPEN')).map((l) => /^CONVERTER_IMPORT_BREAKER_OPEN principal=(\S+) cooldownMs=60000:/.exec(l)?.[1]);
  const tripped = () => logs.error.filter((l) => l.startsWith('CONVERTER_IMPORT_BREAKER_TRIPPED'));
  const STRICT = { importBreakerWindowMs: 60_000, exitStrikes: 3, exitCooldownMs: 60_000 } as const;

  it('production: 3 distinct principals within 10 min trip it; the env knob is clamped to 1–50', () => {
    expect(CONTENT_PARSE_LIMITS.importBreakerPrincipals).toBe(3);
    expect(CONTENT_PARSE_LIMITS.importBreakerWindowMs).toBe(600_000);
    expect(importBreakerPrincipalsFromEnv(undefined)).toBe(3);
    expect(importBreakerPrincipalsFromEnv('junk')).toBe(3);
    expect(importBreakerPrincipalsFromEnv('0')).toBe(1);
    expect(importBreakerPrincipalsFromEnv('99')).toBe(50);
  });

  it('#1094: three principals each end the child once: they are fenced 429 (one _OPEN line each), a fourth imports, edits are served', async () => {
    const { pool } = makePool({ ...STRICT, importBreakerPrincipals: 3 });
    await importExits(pool, 'user:A', 'user:B');
    expect(pool.importBreakerWaitMs()).toBe(0);
    await imports(pool, 'user:A', 'a1'); // below the trip, a first strike is no penalty
    await importExits(pool, 'user:C'); // the third principal trips it
    expect(pool.importBreakerWaitMs()).toBeGreaterThan(0);
    expect(tripped()).toEqual([expect.stringMatching(/^CONVERTER_IMPORT_BREAKER_TRIPPED principals=3 windowMs=60000:/)]);
    expect(openLines()).toEqual(['user:A', 'user:B', 'user:C']);
    // Everyone else keeps importing, every import kind: a page, a zip batch, an import op.
    await imports(pool, 'user:D');
    await expect(pool.toHtml('d', bq('user:D2', { admitted: false, overdraftMs: 0 }))).resolves.toBe('<p>d</p>');
    await expect(pool.runChildOp('import-format', { script: 'd' }, q('user:D3'))).resolves.toBe('import-format:d');
    // The three offenders: the exit cooldown, every import kind.
    for (const who of ['user:A', 'user:B', 'user:C']) await expectFenced(pool, who);
    await expect(pool.runChildOp('import-format', { script: 'x' }, q('user:A'))).rejects.toBeInstanceOf(ConversionBudgetExhaustedException);
    // Edits are never gated, the offenders' included.
    await expect(pool.parse('edit', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'edit' });
    await expect(pool.serialize({ script: 'sleep:1:exp' }, 'html', q('user:B'))).resolves.toBe('serialized:exp');
    expect(openLines()).toHaveLength(3); // one per fence, never per refused request
  });

  it('while it stays tripped, a new principal\'s first import exit fences it (a strike limit of one)', async () => {
    const { pool } = makePool({ ...STRICT, importBreakerPrincipals: 2 });
    await importExits(pool, 'user:A', 'user:B');
    await imports(pool, 'user:D'); // not fenced before its own exit
    await importExits(pool, 'user:D'); // its first exit: the plain answer, then fenced
    await expectFenced(pool, 'user:D');
    expect(pool.strikesOf('user:D')).toBe(0); // spent by the fence
    expect(openLines()).toEqual(['user:A', 'user:B', 'user:D']);
    expect(logs.warn.find((l) => l.startsWith('CONVERTER_EXIT_ATTRIBUTED principal=user:D'))).toMatch(/strikes=1\/3 cooldownMs=60000 /);
    expect(tripped()).toHaveLength(1); // tripped once, not per exit
  });

  it('a rotating attack across windows never refuses an honest principal', async () => {
    const { pool } = makePool({ ...STRICT, importBreakerPrincipals: 2, importBreakerWindowMs: 1_000 });
    for (const round of [['user:A1', 'user:A2'], ['user:B1', 'user:B2'], ['user:C1', 'user:C2']]) {
      await importExits(pool, ...round);
      expect(pool.importBreakerWaitMs()).toBeGreaterThan(0); // tripped: this round's attackers are fenced…
      await imports(pool, 'user:H'); // …and the honest principal imports
      for (const who of round) await expectFenced(pool, who, 50);
      await until(() => pool.importBreakerWaitMs() === 0);
      await imports(pool, 'user:H');
      // The next round starts in a clear window (sooner, it trips again with this round's last principal: also fenced).
      await until(() => pool.importExitPrincipals === 0);
    }
    expect(tripped()).toHaveLength(3);
    expect(openLines()).toEqual(['user:A1', 'user:A2', 'user:B1', 'user:B2', 'user:C1', 'user:C2']);
  });

  it('the fence outlives the breaker: once the window clears the offenders stay in their cooldown', async () => {
    const { pool } = makePool({ ...STRICT, importBreakerPrincipals: 2, importBreakerWindowMs: 500 });
    await importExits(pool, 'user:A', 'user:B');
    await until(() => pool.importBreakerWaitMs() === 0);
    expect(pool.importExitPrincipals).toBeLessThan(2); // the older principal left the window
    for (const who of ['user:A', 'user:B']) {
      expect(pool.cooldownLeft(who)).toBeGreaterThan(0);
      await expectFenced(pool, who, 50);
    }
    await imports(pool, 'user:N');
  });

  it('once the window clears, a principal\'s exit is one strike again, never a fence', async () => {
    const { pool } = makePool({ ...STRICT, importBreakerPrincipals: 2, importBreakerWindowMs: 500 });
    await importExits(pool, 'user:A', 'user:B');
    await until(() => pool.importBreakerWaitMs() === 0 && pool.importExitPrincipals === 0);
    await importExits(pool, 'user:D');
    expect(pool.importBreakerWaitMs()).toBe(0);
    expect(pool.strikesOf('user:D')).toBe(1);
    expect(pool.cooldownLeft('user:D')).toBe(0);
    await imports(pool, 'user:D');
    expect(openLines()).toEqual(['user:A', 'user:B']);
  });

  it('one principal ending the child again and again meets only its own strikes, never the breaker', async () => {
    const { pool } = makePool({ ...STRICT, importBreakerPrincipals: 2 });
    await importExits(pool, 'user:R', 'user:R', 'user:R'); // the third starts R's cooldown
    await expect(pool.parse('exit', 'html', iq('user:R'))).rejects.toBeInstanceOf(ConversionBudgetExhaustedException);
    expect(pool.importExitPrincipals).toBe(1);
    expect(pool.importBreakerWaitMs()).toBe(0);
    await imports(pool, 'user:other');
    expect(openLines()).toEqual([]);
  });

  it('edit-class exits never count toward it', async () => {
    const { pool } = makePool({ ...STRICT, importBreakerPrincipals: 1 });
    for (let i = 0; i < 4; i++) {
      await expect(pool.parse('exit', 'html', q(`user:E${i}`))).rejects.toBeInstanceOf(ContentParseBusyException);
    }
    expect(pool.importBreakerWaitMs()).toBe(0);
    await imports(pool, 'user:N');
    expect(openLines()).toEqual([]);
  });

  it('it stays tripped only until the N-th most recent principal leaves the window, not the latest', async () => {
    const { pool } = makePool({ importBreakerPrincipals: 2, importBreakerWindowMs: 2_000 });
    await importExits(pool, 'user:I0');
    const firstBy = performance.now(); // I0's exit was attributed before its answer
    await until(() => performance.now() - firstBy >= 1_200); // the window's clock, not a state: this case is about time
    await importExits(pool, 'user:I1');
    const wait = pool.importBreakerWaitMs();
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThan(1_000); // ≈ I0's exit + 2 s; never the latest exit's (≈ 2 s from now)
  });

  it('the principals it remembers are bounded: the oldest go first, and the trip is kept', async () => {
    const { pool } = makePool({ ...STRICT, importBreakerPrincipals: 2 }, 'normal', undefined, { importExitsMax: 3 });
    await importExits(pool, 'user:P1', 'user:P2', 'user:P3', 'user:P4', 'user:P5');
    expect(pool.importExitPrincipals).toBe(3); // which ones (the oldest went): import-exit-policy.spec.ts
    expect(pool.importBreakerWaitMs()).toBeGreaterThan(0);
    expect(openLines()).toEqual(['user:P1', 'user:P2', 'user:P3', 'user:P4', 'user:P5']); // all fenced all the same
    // Never below what the breaker reads: a bound of 1 still holds the N = 2 principals that trip it.
    const { pool: tight } = makePool({ ...STRICT, importBreakerPrincipals: 2 }, 'normal', undefined, { importExitsMax: 1 });
    await importExits(tight, 'user:Q1', 'user:Q2');
    expect(tight.importExitPrincipals).toBe(2);
    expect(tight.importBreakerWaitMs()).toBeGreaterThan(0);
  });

  it('the public queue helpers: a single-file import marks its request queue import class; requests are edits', () => {
    expect(requestQueue({ class: 'import' }).class).toBe('import');
    expect(requestQueue().class).toBeUndefined();
  });
});

describe('wiki-v2 issue 1094 the import lane: a write waits behind at most one import op', () => {
  const tick = () => new Promise((r) => setTimeout(r, 50)); // let the callers just started reach their queues
  /** Records the order in which conversions settle (`tag`, or `tag:<error class>`). */
  const recorder = () => {
    const order: string[] = [];
    const track = (p: Promise<unknown>, tag: string) =>
      p.then(
        () => void order.push(tag),
        (e: unknown) => void order.push(`${tag}:${(e as Error)?.constructor?.name}`),
      );
    return { order, track };
  };
  const exportQueue = (principal: string): ConversionQueue => ({ ...bq(principal, { admitted: false, overdraftMs: 0 }), class: 'edit' });

  it('three imports queued and a large edit: the edit goes right after the import op in flight', async () => {
    const { pool } = makePool({ deadlineMs: 5_000, waitMs: 5_000 });
    await pool.parse('warm', 'html', q('user:W'));
    const { order, track } = recorder();
    const all = [track(pool.parse('sleep:400:i1', 'html', iq('user:I1')), 'i1')];
    await until(() => pool.inflight?.principal === 'user:I1');
    all.push(track(pool.parse('sleep:50:i2', 'html', iq('user:I2')), 'i2'));
    all.push(track(pool.toHtml('sleep:50:i3', bq('user:I3', { admitted: false, overdraftMs: 0 })), 'i3'));
    all.push(track(pool.runChildOp('import-refs', { script: 'sleep:50:i4' }, q('user:I4')), 'i4'));
    await tick();
    all.push(track(pool.parse('sleep:50:e', 'html', q('user:E')), 'e'));
    await Promise.all(all);
    // wiki-v2 issue 1105: the non-batch imports (i2, i4) go ahead of the zip op (i3)
    expect(order).toEqual(['i1', 'e', 'i2', 'i4', 'i3']);
  });

  it('wiki-v2 issue 1105: a single-file import (non-batch) goes ahead of queued zip ops', async () => {
    const { pool } = makePool({ deadlineMs: 5_000, waitMs: 5_000 });
    await pool.parse('warm', 'html', q('user:W'));
    const { order, track } = recorder();
    const zip = (p: string) => bq(p, { admitted: false, overdraftMs: 0 });
    const all = [track(pool.toHtml('sleep:400:z1', zip('user:Z1')), 'z1')];
    await until(() => pool.inflight?.principal === 'user:Z1');
    all.push(track(pool.toHtml('sleep:50:z2', zip('user:Z2')), 'z2'));
    all.push(track(pool.runChildOp('import-format', { script: 'sleep:50:z3' }, zip('user:Z3')), 'z3'));
    await tick();
    all.push(track(pool.parse('sleep:50:s', 'html', iq('user:S')), 's'));
    await Promise.all(all);
    expect(order).toEqual(['z1', 's', 'z2', 'z3']);
  });

  it('wiki-v2 issue 1105: a zip op that has waited past the aging bound goes before a later single-file import', async () => {
    const { pool } = makePool({ deadlineMs: 5_000, waitMs: 5_000, smallAgingMs: 200 });
    await pool.parse('warm', 'html', q('user:W'));
    const { order, track } = recorder();
    // A single-file import holds the lane (an urgent holder: its release ages the zip op past the later one).
    const all = [track(pool.parse('sleep:600:s1', 'html', iq('user:S1')), 's1')];
    await until(() => pool.inflight?.principal === 'user:S1');
    all.push(track(pool.toHtml('sleep:50:z', bq('user:Z', { admitted: false, overdraftMs: 0 })), 'z'));
    await tick();
    all.push(track(pool.parse('sleep:50:s2', 'html', iq('user:S2')), 's2'));
    await Promise.all(all);
    expect(order).toEqual(['s1', 'z', 's2']);
  });

  it('a zip export (a batch of EDIT class) does not take the import lane', async () => {
    const { pool } = makePool({ deadlineMs: 5_000, waitMs: 5_000 });
    await pool.parse('warm', 'html', q('user:W'));
    const { order, track } = recorder();
    const all = [track(pool.toHtml('sleep:400:i1', bq('user:I1', { admitted: false, overdraftMs: 0 })), 'i1')];
    await until(() => pool.inflight?.principal === 'user:I1');
    all.push(track(pool.toHtml('sleep:50:i2', bq('user:I2', { admitted: false, overdraftMs: 0 })), 'i2'));
    await tick();
    all.push(track(pool.serialize({ script: 'sleep:50:x' }, 'html', exportQueue('user:X')), 'x'));
    await Promise.all(all);
    expect(order).toEqual(['i1', 'x', 'i2']);
  });

  it('a reload while an import holds the lane stops the lane\'s waiters\' clocks, then hands the lane on', async () => {
    // I2's wait (900 ms) covers I1's 300 ms deadline but not the ~900 ms reload too: served only if the reload is credited.
    const { pool } = makePool({ deadlineMs: 300, waitMs: 900, reloadCreditMs: 2_000 }, ['normal', 'slow-ready:900']);
    await pool.parse('warm', 'html', q('user:W'));
    const i1 = pool.parse('hang', 'html', iq('user:I1')).catch((e) => e);
    await until(() => pool.inflight?.principal === 'user:I1');
    const i2 = pool.parse('i2', 'html', iq('user:I2'));
    await expect(i1).resolves.toBeInstanceOf(ContentTooComplexException);
    await expect(i2).resolves.toEqual({ type: 'doc', label: 'i2' });
    expect(pool.importLaneHeld).toBe(false);
  });

  it('an import whose wait for the converter runs out lets go of the lane', async () => {
    const { pool } = makePool({ deadlineMs: 5_000, waitMs: 3_000 });
    await pool.parse('warm', 'html', q('user:W'));
    const edit = pool.parse('sleep:700:e', 'html', q('user:E'));
    await until(() => pool.inflight?.principal === 'user:E');
    // I1 takes the free lane, then waits for the converter past its own 200 ms wait.
    await expect(pool.parse('i1', 'html', { principal: 'user:I1', class: 'import', waitMs: 200 })).rejects.toBeInstanceOf(
      ContentParseBusyException,
    );
    expect(pool.importLaneHeld).toBe(false);
    await expect(pool.parse('i2', 'html', iq('user:I2'))).resolves.toEqual({ type: 'doc', label: 'i2' });
    await edit;
  });

  it('an import abandoned while it waits for the lane hands it on the moment it gets it, unconverted', async () => {
    const { pool } = makePool({ deadlineMs: 5_000, waitMs: 3_000 });
    await pool.parse('warm', 'html', q('user:W'));
    const i1 = pool.parse('sleep:300:i1', 'html', iq('user:I1'));
    await until(() => pool.inflight?.principal === 'user:I1');
    const ac = new AbortController();
    const i2 = pool.parse('sleep:3000:i2', 'html', { ...iq('user:I2'), signal: ac.signal }).catch((e) => e);
    await tick(); // I2 waits for the lane
    const edit = pool.parse('sleep:1500:e', 'html', q('user:E')); // waits for the converter, not the lane
    await tick();
    ac.abort(new Error('import deadline'));
    await expect(i2).resolves.toMatchObject({ message: 'import deadline' }); // answered at once
    await i1;
    await until(() => pool.inflight?.principal === 'user:E');
    // I2 got the lane as I1 let go of it and handed it straight on: it never waits for the converter holding it.
    await until(() => !pool.importLaneHeld, 600);
    // …and never converted: I3 is served right after the edit, not behind a 3 s conversion of I2's.
    await expect(pool.parse('i3', 'html', iq('user:I3'))).resolves.toEqual({ type: 'doc', label: 'i3' });
    await edit;
  });

  it('an import abandoned while it holds the lane (waiting for the converter) never converts and frees the lane', async () => {
    const { pool } = makePool({ deadlineMs: 5_000, waitMs: 3_000 });
    await pool.parse('warm', 'html', q('user:W'));
    const edit = pool.parse('sleep:500:e', 'html', q('user:E'));
    await until(() => pool.inflight?.principal === 'user:E');
    const ac = new AbortController();
    const i1 = pool.parse('sleep:3000:i1', 'html', { ...iq('user:I1'), signal: ac.signal }).catch((e) => e);
    await until(() => pool.importLaneHeld);
    ac.abort(new Error('import deadline'));
    await expect(i1).resolves.toMatchObject({ message: 'import deadline' });
    await edit;
    await until(() => !pool.importLaneHeld, 1_000);
    await expect(pool.parse('i2', 'html', { principal: 'user:I2', class: 'import', waitMs: 1_500 })).resolves.toEqual({
      type: 'doc',
      label: 'i2',
    });
  });

  it('a zip import waiting for its budget refill does not hold the lane', async () => {
    let sleeps = 0;
    let wake: () => void = () => undefined;
    const limits = { ...LIMITS, deadlineMs: 5_000, budgetCapacityMs: 100, budgetRefillMsPerMinute: 60_000 };
    // The first refill wait never ends until the case says so; any later one is real.
    const budget = new ConversionBudget(limits, {
      sleep: (ms) =>
        sleeps++ === 0 ? new Promise<void>((resolve) => (wake = resolve)) : new Promise<void>((resolve) => setTimeout(resolve, ms)),
    });
    const { spawn } = fixtureSpawner();
    const pool = new ContentParsePool(limits, spawn, budget);
    pools.push(pool);
    // B's own edit spends B's budget (charged on settle); B's zip import, admitted while it was still full, then waits
    // for the refill inside B's turn.
    const edit = pool.parse('sleep:300:eb', 'html', q('user:B'));
    await until(() => pool.inflight?.principal === 'user:B');
    const zip = pool.toHtml('page', bq('user:B', { admitted: false, overdraftMs: 0 }));
    await edit;
    await until(() => sleeps === 1);
    expect(pool.importLaneHeld).toBe(false);
    await expect(pool.parse('i', 'html', { principal: 'user:I', class: 'import', waitMs: 1_000 })).resolves.toEqual({ type: 'doc', label: 'i' });
    wake();
    await expect(zip).resolves.toBe('<p>page</p>');
  });
});

describe('wiki-v2 issue 1094 the converter start backoff', () => {
  const backoffs = () =>
    logs.error.filter((l) => l.startsWith('CONVERTER_START_BACKOFF')).map((l) => Number(/^CONVERTER_START_BACKOFF delayMs=(\d+):/.exec(l)?.[1]));
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms)); // this case is about time

  it('after the active child fails to start, conversions answer 503 at once and nothing is launched until the backoff ends; then one probe; a load resets it', async () => {
    const { pool, spawned } = makePool({}, ['throw-on-load', 'throw-on-load', 'normal', 'throw-on-load', 'normal'], undefined, {
      startBackoff: { baseMs: 400, maxMs: 10_000 },
    });
    await expect(pool.parse('a', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(spawned).toHaveLength(1);
    expect(backoffs()).toEqual([400]);
    // Inside the backoff: 503 engine_busy at once, every class, and no launch.
    for (const queue of [q('user:B'), iq('user:C')]) {
      const err = await pool.parse('b', 'html', queue).catch((e) => e);
      expect(err).toBeInstanceOf(ContentParseBusyException);
      expect(err.getResponse()).toMatchObject({ code: 'engine_busy' });
    }
    expect(spawned).toHaveLength(1);
    expect(logs.error.filter((l) => l.startsWith('CONTENT_PARSE_WORKER_START_FAILED: not launched: backing off'))).toHaveLength(2);
    await pause(450);
    // The probe: one launch; it fails too, so the backoff doubles.
    await expect(pool.parse('c', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    expect(spawned).toHaveLength(2);
    expect(backoffs()).toEqual([400, 800]);
    await pause(850);
    await expect(pool.parse('d', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'd' });
    expect(spawned).toHaveLength(3);
    // A load reset it: the next failure starts over at the base delay.
    await expect(pool.parse('exit', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await until(() => backoffs().length === 3);
    expect(backoffs()).toEqual([400, 800, 400]);
  });

  it('a launch that throws backs off too, doubling to the cap', async () => {
    let launches = 0;
    const pool = new ContentParsePool(
      LIMITS,
      () => {
        launches++;
        throw new Error('spawn EAGAIN');
      },
      undefined,
      { startBackoff: { baseMs: 400, maxMs: 1_000 } },
    );
    pools.push(pool);
    for (const [i, delay] of [400, 800, 1_000, 1_000].entries()) {
      await expect(pool.parse('a', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
      expect(launches).toBe(i + 1);
      await expect(pool.parse('b', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException); // inside it
      expect(launches).toBe(i + 1);
      await pause(delay + 30);
    }
    expect(backoffs()).toEqual([400, 800, 1_000, 1_000]);
  });

  it('wiki-v2 issue 1105: the backoff 503 says when the next launch is tried (its Retry-After); other 503s keep the default', async () => {
    const { pool } = makePool({}, ['throw-on-load', 'normal'], undefined, { startBackoff: { baseMs: 4_000, maxMs: 60_000 } });
    const failed = await pool.parse('a', 'html', q('user:A')).catch((e) => e); // the failed start itself
    expect(failed).toBeInstanceOf(ContentParseBusyException);
    expect(failed.getResponse()).toMatchObject({ code: 'engine_busy' });
    expect(failed.retryAfterSeconds).toBe(4);
    const inside = await pool.parse('b', 'html', iq('user:B')).catch((e) => e); // refused at once, inside the backoff
    expect(inside).toBeInstanceOf(ContentParseBusyException);
    expect(inside.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(inside.retryAfterSeconds).toBeLessThanOrEqual(4);
    expect(ownRetryAfterSec(inside)).toBe(inside.retryAfterSeconds);
    const { pool: up } = makePool();
    const exited = await up.parse('exit', 'html', q('user:A')).catch((e) => e);
    expect(exited).toBeInstanceOf(ContentParseBusyException);
    expect(ownRetryAfterSec(exited)).toBeUndefined();
  });

  it('wiki-v2 issue 1105: a loaded spare is used during the backoff (no launch, no 503)', async () => {
    // The active child dies; the oldest (still loading) spare is promoted and fails to load, so the start backs off. The
    // other spare has loaded meanwhile: it takes over at once.
    const { pool, spawned } = makePool({ spareChildren: 2 }, ['normal', 'exit-after:400', 'slow-ready:1200'], undefined, {
      startBackoff: { baseMs: 30_000, maxMs: 60_000 },
    });
    await pool.parse('warm', 'html', q('user:A'));
    await until(() => spawned.length === 3);
    await expect(pool.parse('exit', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await until(() => backoffs().length === 1);
    await until(() => pool.readySpares === 1);
    await expect(pool.parse('after', 'html', q('user:B'))).resolves.toEqual({ type: 'doc', label: 'after' });
    expect(spawned).toHaveLength(3);
    expect(backoffs()).toEqual([30_000]);
  });

  it('wiki-v2 issue 1105: a child stopped on purpose while loading (close) is not a failed start: no backoff', async () => {
    const { pool, spawned } = makePool({}, ['never-ready', 'normal'], undefined, { startBackoff: { baseMs: 30_000, maxMs: 60_000 } });
    const loading = pool.parse('a', 'html', q('user:A')).catch((e) => e);
    await until(() => spawned.length === 1);
    await pool.close();
    expect(await loading).toBeInstanceOf(ContentParseBusyException);
    await expect(pool.parse('b', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'b' });
    expect(spawned).toHaveLength(2);
    expect(backoffs()).toEqual([]);
  });

  it('a converter that starts never backs off, kills and replacements included', async () => {
    const { pool, spawned } = makePool({ deadlineMs: 300 });
    await pool.parse('a', 'html', q('user:A'));
    await expect(pool.parse('hang', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentTooComplexException);
    await expect(pool.parse('exit', 'html', q('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    await expect(pool.parse('b', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'b' });
    expect(spawned).toHaveLength(3);
    expect(backoffs()).toEqual([]);
  });
});

describe('wiki-v2 issue 1032 the batch overdraft', () => {
  it('production: 480 s (the import pre-pass is converter time now); the env knob is clamped to 30 s–10 min', () => {
    expect(CONTENT_PARSE_LIMITS.batchOverdraftMs).toBe(480_000);
    expect(batchOverdraftFromEnv(undefined)).toBe(480_000);
    expect(batchOverdraftFromEnv('junk')).toBe(480_000);
    expect(batchOverdraftFromEnv('1')).toBe(30_000);
    expect(batchOverdraftFromEnv('120000')).toBe(120_000);
    expect(batchOverdraftFromEnv('9e9')).toBe(600_000);
  });
});

describe('wiki-v2 issue 1032 the data-cap canary', () => {
  it('on Linux, a child whose canary failed: import-class work is refused 503 (logged CONVERTER_RLIMIT_MISSING once per child); edits are served', async () => {
    const { pool } = makePool({ spareChildren: 0 }, 'canary-fail', 'linux');
    // The very first request is import class: the child's canary is learned after it loads, before dispatch.
    const first = await pool.parse('x', 'html', iq('user:I')).catch((e) => e);
    expect(first).toBeInstanceOf(ConverterImportsUnavailableException);
    expect(first.retryAfterSeconds).toBe(60);
    await expect(pool.parse('edit', 'html', q('user:E'))).resolves.toEqual({ type: 'doc', label: 'edit' });
    // Known now: refused at admission.
    const zip = batchConversion('file-task:9', 'U');
    await expect(pool.toHtml('page', zip)).rejects.toBeInstanceOf(ConverterImportsUnavailableException);
    await expect(pool.runChildOp('import-attachments', { script: 'x' }, q('user:U'))).rejects.toBeInstanceOf(
      ConverterImportsUnavailableException,
    );
    expect(logs.error.filter((l) => l.startsWith('CONVERTER_RLIMIT_MISSING'))).toHaveLength(1);
    expect(logs.error.find((l) => l.startsWith('CONVERTER_RLIMIT_MISSING'))).toMatch(/dataCapMb=1536 reason=fixture/);
    expect(logs.log.filter((l) => l.startsWith('CONVERTER_RLIMIT_OK'))).toHaveLength(0);
  });

  it('on Linux, a passing canary lets import-class work through', async () => {
    const { pool } = makePool({ spareChildren: 0 }, 'normal', 'linux');
    await expect(pool.parse('x', 'html', iq('user:I'))).resolves.toEqual({ type: 'doc', label: 'x' });
    expect(logs.error.filter((l) => l.startsWith('CONVERTER_RLIMIT_MISSING'))).toHaveLength(0);
    // the positive signal a post-release check reads, once per child
    expect(logs.log.filter((l) => l.startsWith('CONVERTER_RLIMIT_OK'))).toEqual([expect.stringMatching(/^CONVERTER_RLIMIT_OK pid=\S+ dataCapMb=1536$/)]);
  });

  it('off Linux (dev macOS) the canary is not checked and nothing is refused', async () => {
    const { pool } = makePool({ spareChildren: 0 }, 'canary-fail', 'darwin');
    await expect(pool.parse('x', 'html', iq('user:I'))).resolves.toEqual({ type: 'doc', label: 'x' });
    expect(logs.error.filter((l) => l.startsWith('CONVERTER_RLIMIT_MISSING'))).toHaveLength(0);
    expect(logs.log.filter((l) => l.startsWith('CONVERTER_RLIMIT_OK'))).toHaveLength(0);
  });
});

describe('wiki-v2 issue 1032 small writes interleaved with repeated import exits', () => {
  it('each small write waits at most the one import op in flight (served by the spare, never behind a respawn)', async () => {
    const SMALL = (tag: string) => `sleep:5:${tag}`; // ≤ 12 bytes: small
    const { pool, spawned } = makePool({
      spareChildren: 1,
      smallInputBytes: 12,
      deadlineMs: 300,
      waitMs: 3_000,
      exitCooldownMs: 600_000,
      importBreakerPrincipals: 1_000_000,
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
      await until(() => pool.inflight?.principal === `user:I${k + 1}`); // import k+1 holds the converter now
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

describe('wiki-v2 issue 1055 child messages the engine does not expect', () => {
  it('a message that is not an object is ignored: the conversion gets its own reply', async () => {
    const { pool } = makePool();
    await expect(pool.parse('primitive', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'primitive' });
    await expect(pool.parse('after', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'after' });
  });

  it('a message that is not an object before the ready message is ignored: the child still loads', async () => {
    const { pool } = makePool({}, 'primitive-ready');
    await expect(pool.parse('x', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'x' });
  });

  it('a reply with a reason the engine does not know is 503 engine_busy, logged without the reason, and the child keeps serving', async () => {
    const { pool, spawned } = makePool();
    await expect(pool.parse('unknown-reason', 'html', iq('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    const line = logs.error.find((l) => l.startsWith('CONTENT_PARSE_WORKER_CRASHED reason=bad_reply'));
    expect(line).toBeDefined();
    expect(line).not.toContain('not-a-reason');
    expect(pool.strikesOf('user:A')).toBe(0); // not attributed
    await expect(pool.parse('after', 'html', iq('user:A'))).resolves.toEqual({ type: 'doc', label: 'after' });
    expect(spawned).toHaveLength(1); // the same child answered
  });
});

describe('wiki-v2 issue 1055 an imported page is import class whatever queue it is given', () => {
  it('on Linux with a failed data-cap canary, parsePage on an edit-class queue is refused like any import', async () => {
    const { pool } = makePool({ spareChildren: 0 }, 'canary-fail', 'linux');
    await expect(pool.parsePage('x', 'html', q('user:A'), {})).rejects.toBeInstanceOf(ConverterImportsUnavailableException);
    // the same queue's plain parse is an edit and goes through
    await expect(pool.parse('x', 'html', q('user:A'))).resolves.toEqual({ type: 'doc', label: 'x' });
  });
});

describe('wiki-v2 issue 1055 the converter refusals say what happened, in plain words', () => {
  const messageOf = (err: unknown) => ((err as ConversionBudgetExhaustedException).getResponse() as { message: string }).message;

  it('an attributed exit: 503 engine_busy that says the converter stopped and suggests splitting the content', async () => {
    const { pool } = makePool({ exitCooldownMs: 0 });
    const err = await pool.parse('exit', 'html', q('user:E')).catch((e) => e);
    expect(err).toBeInstanceOf(ContentParseBusyException);
    expect(err.getResponse()).toEqual({
      message:
        'the content converter stopped while converting this content, so it was not applied; if it happens again, split it into smaller pages',
      code: 'engine_busy',
    });
  });

  it("the person's exit cooldown: 429 conversion_budget_exhausted naming an earlier conversion from this account", async () => {
    const { pool } = makePool({ exitCooldownMs: 60_000, exitStrikes: 1 });
    await expect(pool.parse('exit', 'html', iq('user:A'))).rejects.toBeInstanceOf(ContentParseBusyException);
    const err = await pool.parse('again', 'html', iq('user:A')).catch((e) => e);
    expect(err).toBeInstanceOf(ConversionBudgetExhaustedException);
    expect(err.getResponse()).toMatchObject({ code: 'conversion_budget_exhausted' });
    expect(messageOf(err)).toMatch(/^an earlier conversion from this account stopped the content converter; retry in \d+ s$/);
    expect(messageOf(err)).toContain(`retry in ${err.retryAfterSeconds} s`);
  });

  it('a batch stopped by its own exit: 429 conversion_budget_exhausted naming an earlier page of this import', async () => {
    const { pool } = makePool({ exitCooldownMs: 0 });
    const zip = batchConversion('file-task:1', null);
    await expect(pool.toHtml('exit', zip)).rejects.toBeInstanceOf(ContentParseBusyException);
    const err = await pool.toHtml('next', zip).catch((e) => e);
    expect(err).toBeInstanceOf(ConversionBudgetExhaustedException);
    expect(err.getResponse()).toMatchObject({ code: 'conversion_budget_exhausted' });
    expect(messageOf(err)).toMatch(/^an earlier page of this import stopped the content converter, so the import was stopped; retry in \d+ s$/);
  });

  it('the budget refusal keeps its text', () => {
    expect(messageOf(new ConversionBudgetExhaustedException(40))).toBe('this account is using the content converter heavily; retry in 40 s');
  });

  it('imports refused for a missing data cap say only that imports are unavailable for now', () => {
    expect((new ConverterImportsUnavailableException(60).getResponse() as { message: string }).message).toBe(
      'imports are temporarily unavailable on this server; nothing was imported — retry later',
    );
  });
});
