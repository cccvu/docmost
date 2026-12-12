/**
 * wiki-v2 issue 1032 — the REAL converter child (content-parse.child.ts, loaded through ts-node from `src` as `dist` loads
 * the compiled file) under the real launcher: isolation (a heap-limit exit, a native spike against the kernel data cap, the
 * deadline's SIGKILL, another abnormal exit), IPC disconnect, its environment (an allowlist: no engine secret reaches
 * it), the boot canary, the op table and its gates. The deaths are produced
 * by test-only ops, registered only under NODE_ENV=test AND CCC_CONVERTER_TEST_OPS=1 (pinned below). Linux-only
 * cases (the data cap is a Linux mechanism; macOS cannot lower RLIMIT_DATA) are skipped elsewhere, saying why.
 * Gated (src/editor-compat).
 */
import { BadRequestException, Logger } from '@nestjs/common';
import { CONVERTER_NICE, lowerConverterPriority, rlimitCanary, parseDataLimit, type CanaryProbe, type NiceProbe } from './content-parse.child';
import { childOps, dispatch, testOpsEnabled, TEST_OP_NAMES } from './content-parse.ops';
import {
  CONTENT_PARSE_LIMITS,
  ContentParseBusyException,
  ContentParsePool,
  ContentTooComplexException,
  ConverterImportsUnavailableException,
  spawnContentParseChild,
  type ChildOpName,
  type ContentParseLimits,
  type ConversionQueue,
  type SpawnConverter,
} from './content-parse.service';
import { classifyThrown, type ParseRequest } from './content-parse.worker';
import { CONVERTER_DATA_CAP_ENV, CONVERTER_TEST_OPS_ENV } from './converter-protocol';
import { CONVERTER_ENV_ALLOWLIST, CONVERTER_SHELL, classifyChildExit, converterArgv, converterEnv } from './converter-process';
import { readdirSync, readFileSync } from 'node:fs';

const LINUX = process.platform === 'linux';
const onLinux = LINUX ? it : it.skip;
if (!LINUX) {
  console.info(`wiki-v2 issue 1032: the data-cap cases are skipped on ${process.platform}: RLIMIT_DATA is enforced (and checked) on Linux only`);
}

const STARTUP_MS = 90_000; // ts-node compiles the parsers when a child starts; allow for a slow CI runner
jest.setTimeout(180_000);

/** The real child, with the test-only ops registered. */
const spawnWithTestOps: SpawnConverter = (opts) => spawnContentParseChild({ ...opts, env: { ...opts.env, [CONVERTER_TEST_OPS_ENV]: '1' } });

const SPEC_LIMITS: ContentParseLimits = {
  ...CONTENT_PARSE_LIMITS,
  startupMs: STARTUP_MS,
  // A smaller heap than production so the heap-limit exit is quick; still far above what loading the parsers needs.
  memoryMb: 384,
  budgetCapacityMs: 1e12,
  budgetRefillMsPerMinute: 1e12,
  exitCooldownMs: 0,
  exitStrikes: 3,
};

const pools: ContentParsePool[] = [];
afterAll(async () => {
  await Promise.all(pools.map((p) => p.close()));
});
const logs: string[] = [];
beforeEach(() => {
  logs.length = 0;
  for (const level of ['warn', 'error', 'log', 'debug'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logs.push(String(args[0])));
  }
});
afterEach(() => jest.restoreAllMocks());

const q = (principal: string): ConversionQueue => ({ principal, waitMs: STARTUP_MS });
const until = async (cond: () => boolean, ms = 30_000): Promise<void> => {
  const by = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > by) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
};
const exitLine = () => logs.find((l) => l.startsWith('CONVERTER_CHILD_EXIT'));
const testOp = (pool: ContentParsePool, op: (typeof TEST_OP_NAMES)[number], principal: string) =>
  pool.runChildOp(op as unknown as ChildOpName, {}, q(principal));

describe('wiki-v2 issue 1032 the real child: isolation', () => {
  // One pool for the death cases, with a hot spare, so each replacement is already loaded.
  let pool: ContentParsePool;
  beforeAll(async () => {
    pool = new ContentParsePool({ ...SPEC_LIMITS, deadlineMs: 5_000 }, spawnWithTestOps);
    pools.push(pool);
    await pool.parse('<p>warm</p>', 'html', q('background'));
  });
  const stillServes = async () => {
    await expect(pool.parse('<p>after</p>', 'html', q('background'))).resolves.toMatchObject({ type: 'doc' });
  };

  it('a heap-limit exit kills only the child → 422; logged reason=memory; the engine converts the next request', async () => {
    const err = await testOp(pool, 'test-heap-limit', 'user:heap').catch((e) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    await until(() => exitLine() !== undefined);
    expect(exitLine()).toMatch(/^CONVERTER_CHILD_EXIT reason=memory op=test-heap-limit principal=user:heap class=edit /);
    await stillServes();
  });

  it('the deadline is enforced with SIGKILL: the hung child is gone → 422, logged reason=deadline', async () => {
    const fast = new ContentParsePool({ ...SPEC_LIMITS, deadlineMs: 1_500, spareChildren: 0 }, spawnWithTestOps);
    pools.push(fast);
    await fast.parse('<p>warm</p>', 'html', q('background'));
    await expect(testOp(fast, 'test-hang', 'user:hang')).rejects.toBeInstanceOf(ContentTooComplexException);
    await until(() => exitLine() !== undefined);
    const line = exitLine() as string;
    expect(line).toMatch(/^CONVERTER_CHILD_EXIT reason=deadline op=test-hang principal=user:hang class=edit role=active pid=\d+ code=null signal=SIGKILL$/);
    const pid = Number(/pid=(\d+)/.exec(line)?.[1]);
    expect(() => process.kill(pid, 0)).toThrow(); // ESRCH: the process is gone, not merely forgotten
  });

  it('an abnormal exit that is not about memory → 503 engine_busy; logged reason=exit', async () => {
    await expect(testOp(pool, 'test-exit', 'user:exit')).rejects.toBeInstanceOf(ContentParseBusyException);
    await until(() => exitLine() !== undefined);
    expect(exitLine()).toMatch(/^CONVERTER_CHILD_EXIT reason=exit op=test-exit principal=user:exit class=edit .* code=3 signal=null$/);
    await stillServes();
  });

  onLinux('a native allocation spike hits the kernel data cap → 422; the engine converts the next request', async () => {
    // A pool of its own with a smaller cap (768 MiB, still above the 384 MiB heap and the load), closed afterwards, so
    // the spike's touched pages never squeeze the other cases (or the jest workers) under the container's limit.
    const capped = new ContentParsePool({ ...SPEC_LIMITS, dataCapMb: 768, deadlineMs: 20_000, spareChildren: 0 }, spawnWithTestOps);
    try {
      await capped.parse('<p>warm</p>', 'html', q('background'));
      expect(logs.some((l) => l.startsWith('CONVERTER_RLIMIT_MISSING'))).toBe(false); // the canary proved the cap
      const err = await testOp(capped, 'test-native-spike', 'user:native').catch((e) => e);
      // Either the cap refuses an ArrayBuffer (a RangeError the child answers `memory`) or V8/malloc aborts (a memory
      // death). Never a deadline: the cap stops it long before.
      expect(err).toBeInstanceOf(ContentTooComplexException);
      expect(logs.some((l) => /CONTENT_PARSE_TOO_COMPLEX reason=(memory|heap) /.test(l))).toBe(true);
      await expect(capped.parse('<p>after</p>', 'html', q('background'))).resolves.toMatchObject({ type: 'doc' });
    } finally {
      await capped.close();
    }
  });

  it('an import op is served by the lazily loaded import-prepass module; a payload it cannot read is 400, never an abnormal exit', async () => {
    await expect(pool.runChildOp('import-format', { html: '<p>x</p>' }, q('user:imp'))).resolves.toEqual({
      html: '<html><head></head><body><p>x</p></body></html>',
    });
    await expect(pool.runChildOp('import-format', { nope: true }, q('user:imp'))).rejects.toBeInstanceOf(BadRequestException);
    await stillServes();
  });

  it('deep nesting still answers too_complex (depth) at the child\'s 984 KiB stack, before the deadline', async () => {
    await stillServes(); // a loaded child, so the time below is the conversion's
    logs.length = 0;
    const started = performance.now();
    await expect(pool.parse('<div>'.repeat(30_000) + 'x', 'html', q('user:deep'))).rejects.toBeInstanceOf(
      ContentTooComplexException,
    );
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(logs.some((l) => l.startsWith('CONTENT_PARSE_TOO_COMPLEX reason=depth'))).toBe(true);
    expect(exitLine()).toBeUndefined(); // answered by the child, which lives on
  });
});

describe('wiki-v2 issue 1032 the real child: lifecycle and canary', () => {
  it('the child exits when its IPC channel disconnects (it never outlives the engine)', async () => {
    const proc = spawnContentParseChild({ memoryMb: 384, dataCapMb: CONTENT_PARSE_LIMITS.dataCapMb });
    const ready = await new Promise<{ ready: boolean; canary: { checked: boolean; ok: boolean } }>((resolve, reject) => {
      proc.once('message', resolve as (m: unknown) => void);
      proc.once('exit', () => reject(new Error('exited before ready')));
    });
    expect(ready.ready).toBe(true);
    // The canary rides on the ready message: proven on Linux, not checked elsewhere.
    expect(ready.canary).toEqual(LINUX ? { checked: true, ok: true } : expect.objectContaining({ checked: false }));
    const exited = new Promise<number | null>((resolve) => proc.once('exit', (code) => resolve(code)));
    proc.disconnect();
    await expect(exited).resolves.toBe(0);
  });

  onLinux('a secret in the engine\'s environment never reaches the real child (its /proc environ)', async () => {
    const planted = { APP_SECRET: 'planted-app-secret-1032', DATABASE_URL: 'postgres://planted', CCC_PLANTED_UNKNOWN: 'planted-unknown-value-1032' };
    Object.assign(process.env, planted);
    let proc: ReturnType<typeof spawnContentParseChild> | undefined;
    try {
      proc = spawnContentParseChild({ memoryMb: 384, dataCapMb: CONTENT_PARSE_LIMITS.dataCapMb });
      await new Promise<void>((resolve, reject) => {
        proc?.once('message', () => resolve());
        proc?.once('exit', () => reject(new Error('exited before ready')));
      });
      // Node's own: after `exec`, the environment node was started with (bash adds its PWD/SHLVL/_ bookkeeping).
      const environ = readFileSync(`/proc/${proc.pid}/environ`, 'utf8').split('\0').filter(Boolean);
      const names = environ.map((kv) => kv.slice(0, kv.indexOf('=')));
      for (const [name, value] of Object.entries(planted)) {
        expect(names).not.toContain(name);
        expect(environ.join('\n')).not.toContain(value);
      }
      const expected = new Set([
        ...CONVERTER_ENV_ALLOWLIST,
        CONVERTER_DATA_CAP_ENV,
        'TS_NODE_PROJECT', // the launch's own (running from sources)
        'NODE_CHANNEL_FD', // the IPC channel's, added by Node at spawn
        'NODE_CHANNEL_SERIALIZATION_MODE',
        'PWD', // bash's own
        'OLDPWD',
        'SHLVL',
        '_',
      ]);
      expect(names.filter((n) => !expected.has(n))).toEqual([]);
      expect(names).toContain(CONVERTER_DATA_CAP_ENV); // anti-vacuity: it is the child's environment being read
    } finally {
      for (const name of Object.keys(planted)) delete process.env[name];
      proc?.kill('SIGKILL');
    }
  });

  onLinux('a child whose data cap is not the configured one fails its canary: imports 503, edits served', async () => {
    // The launcher sets one cap; the child is told to expect another, as if `ulimit -d` had not taken effect.
    const wrongCap: SpawnConverter = (opts) =>
      spawnContentParseChild({ ...opts, env: { [CONVERTER_DATA_CAP_ENV]: String(opts.dataCapMb * 1024 * 1024 + 4096) } });
    const pool = new ContentParsePool({ ...SPEC_LIMITS, spareChildren: 0 }, wrongCap);
    pools.push(pool);
    await expect(pool.parse('<p>edit</p>', 'html', q('user:E'))).resolves.toMatchObject({ type: 'doc' });
    expect(logs.some((l) => l.startsWith('CONVERTER_RLIMIT_MISSING'))).toBe(true);
    await expect(pool.parse('<p>imp</p>', 'html', { ...q('user:I'), class: 'import' })).rejects.toBeInstanceOf(
      ConverterImportsUnavailableException,
    );
  });
});

describe('wiki-v2 #1119 the real child runs below the engine\'s CPU priority', () => {
  onLinux('every thread of a loaded child is at nice CONVERTER_NICE or above, and its ready message says so', async () => {
    const proc = spawnContentParseChild({ memoryMb: 384, dataCapMb: CONTENT_PARSE_LIMITS.dataCapMb });
    try {
      const ready = await new Promise<{ nice?: unknown }>((resolve, reject) => {
        proc.once('message', resolve as (m: unknown) => void);
        proc.once('exit', () => reject(new Error('exited before ready')));
      });
      expect(ready.nice).toEqual({ checked: true, ok: true });
      // field 19 of /proc/<pid>/task/<tid>/stat, counted after the command name's closing parenthesis
      const niceOf = (tid: string) => Number(readFileSync(`/proc/${proc.pid}/task/${tid}/stat`, 'utf8').split(') ')[1].split(' ')[16]);
      const tids = readdirSync(`/proc/${proc.pid}/task`);
      expect(tids.length).toBeGreaterThan(1); // anti-vacuity: node runs several threads
      expect(tids.map(niceOf).filter((n) => n < CONVERTER_NICE)).toEqual([]);
      expect(niceOf(String(proc.pid))).toBe(Math.max(CONVERTER_NICE, readNiceOfSelf())); // the main thread itself
    } finally {
      proc.kill('SIGKILL');
    }
  });
});

/** This (engine-side) process's own nice: the child starts from it and only ever raises it. */
function readNiceOfSelf(): number {
  return Number(readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ')[16]);
}

describe('wiki-v2 #1119 lowering the converter\'s priority (any platform: injected probe)', () => {
  const probe = (nices: Record<number, number>, over: Partial<NiceProbe> = {}): NiceProbe & { nices: Record<number, number> } => ({
    nices,
    platform: 'linux',
    threads: () => Object.keys(nices).map(Number),
    getPriority: (tid) => nices[tid],
    setPriority: (tid, nice) => {
      nices[tid] = nice;
    },
    ...over,
  });

  it('raises every thread below it, and never lowers one above it', () => {
    const p = probe({ 10: 0, 11: 0, 12: 15 });
    expect(lowerConverterPriority(5, p)).toEqual({ checked: true, ok: true });
    expect(p.nices).toEqual({ 10: 5, 11: 5, 12: 15 });
  });

  it('reports a thread it could not move, and a failure to list or set, without throwing', () => {
    const stuck = probe({ 10: 0, 11: 0 }, { setPriority: (tid, nice) => void (tid === 10 && (stuck.nices[10] = nice)) });
    expect(lowerConverterPriority(5, stuck)).toEqual({ checked: true, ok: false, reason: 'threads 11 below nice 5' });
    const denied = probe({ 10: 0 }, { setPriority: () => { throw new Error('EACCES'); } });
    expect(lowerConverterPriority(5, denied)).toEqual({ checked: true, ok: false, reason: 'EACCES' });
    const unlisted = probe({}, { threads: () => { throw new Error('ENOENT'); } });
    expect(lowerConverterPriority(5, unlisted)).toEqual({ checked: true, ok: false, reason: 'ENOENT' });
  });

  it('is not done off Linux', () => {
    const p = probe({ 10: 0 }, { platform: 'darwin' });
    expect(lowerConverterPriority(5, p)).toMatchObject({ checked: false, ok: true });
    expect(p.nices).toEqual({ 10: 0 });
  });
});

describe('wiki-v2 issue 1032 the boot canary (any platform: injected probe)', () => {
  const CAP = 1536 * 1024 * 1024;
  const limits = (soft: string) =>
    `Limit                     Soft Limit           Hard Limit           Units     \nMax cpu time              unlimited            unlimited            seconds   \nMax data size             ${soft}           ${soft}           bytes     \nMax stack size            8388608              unlimited            bytes     \n`;
  const probe = (over: Partial<CanaryProbe>): CanaryProbe => ({
    platform: 'linux',
    readLimits: () => limits(String(CAP)),
    allocate: () => {
      throw new RangeError('Array buffer allocation failed');
    },
    ...over,
  });

  it('passes when the soft limit equals the cap and allocating the cap fails', () => {
    expect(parseDataLimit(limits(String(CAP)))).toBe(CAP);
    expect(rlimitCanary(CAP, probe({}))).toEqual({ checked: true, ok: true });
  });

  it.each([
    ['no limit', probe({ readLimits: () => limits('unlimited') })],
    ['another limit', probe({ readLimits: () => limits(String(CAP * 2)) })],
    ['the cap allocates', probe({ allocate: () => new ArrayBuffer(8) })],
    ['/proc unreadable', probe({ readLimits: () => { throw new Error('ENOENT'); } })],
    ['no Max data size line', probe({ readLimits: () => 'nothing here' })],
  ])('fails on Linux with %s', (_n, p) => {
    expect(rlimitCanary(CAP, p)).toMatchObject({ checked: true, ok: false });
  });

  it('fails with no configured cap (the env var missing)', () => {
    expect(rlimitCanary(Number(undefined), probe({}))).toMatchObject({ checked: true, ok: false });
  });

  it('is not checked off Linux', () => {
    expect(rlimitCanary(CAP, probe({ platform: 'darwin' }))).toMatchObject({ checked: false, ok: true });
  });
});

describe('wiki-v2 issue 1032 the launcher and the death classifier', () => {
  it('passes every value as a positional parameter: the script is a constant', () => {
    const argv = converterArgv({ entry: '/x/y.js', memoryMb: 1024, dataCapMb: 1536, nodeArgs: ['-r', 'z'] });
    expect(argv.slice(0, 4)).toEqual(['-c', CONVERTER_SHELL, 'ccc-converter', String(1536 * 1024)]);
    expect(argv.slice(4)).toEqual([process.execPath, '--max-old-space-size=1024', '--stack-size=984', '-r', 'z', '/x/y.js']);
    expect(CONVERTER_SHELL).toBe('ulimit -d "$1" 2>/dev/null; shift; exec "$@"');
  });

  it('hands the child its cap, and strips the test-op flag outside NODE_ENV=test', () => {
    const launch = { entry: '/e', memoryMb: 1, dataCapMb: 2 };
    const flag = { [CONVERTER_TEST_OPS_ENV]: '1' };
    expect(converterEnv({ ...launch, env: flag }, { NODE_ENV: 'production' })).toEqual({
      NODE_ENV: 'production',
      [CONVERTER_DATA_CAP_ENV]: String(2 * 1024 * 1024),
    });
    expect(converterEnv({ ...launch, env: flag }, { NODE_ENV: 'test' })[CONVERTER_TEST_OPS_ENV]).toBe('1');
    // The engine's own copy of the flag is never passed on: only a launch names it.
    expect(converterEnv(launch, { NODE_ENV: 'test', ...flag })[CONVERTER_TEST_OPS_ENV]).toBeUndefined();
  });

  it('the environment is a closed allowlist: no engine secret, no unknown variable, no NODE_OPTIONS or BASH_ENV', () => {
    const engine: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      NODE_ENV: 'production',
      TZ: 'UTC',
      LANG: 'C.UTF-8',
      APP_SECRET: 'planted-app-secret',
      DATABASE_URL: 'postgres://u:planted@db/x',
      REDIS_URL: 'redis://:planted@redis',
      AWS_SECRET_ACCESS_KEY: 'planted',
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/planted',
      SES_SMTP_PASSWORD: 'planted',
      NODE_OPTIONS: '--require /planted.js',
      BASH_ENV: '/planted.sh',
      'BASH_FUNC_x%%': '() { :; }',
      SOME_FUTURE_VARIABLE: 'x',
    };
    const env = converterEnv({ entry: '/e', memoryMb: 1, dataCapMb: 2, env: { TS_NODE_PROJECT: '/p/tsconfig.json' } }, engine);
    expect(env).toEqual({
      PATH: '/usr/bin:/bin',
      NODE_ENV: 'production',
      TZ: 'UTC',
      LANG: 'C.UTF-8',
      [CONVERTER_DATA_CAP_ENV]: String(2 * 1024 * 1024),
      TS_NODE_PROJECT: '/p/tsconfig.json',
    });
    // The list itself: a reviewed, closed set (a new entry is a deliberate change here).
    expect([...CONVERTER_ENV_ALLOWLIST].sort()).toEqual(['LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'NODE_ENV', 'PATH', 'TZ']);
  });

  it.each([
    [{ signal: 'SIGKILL', stderr: '', killedFor: 'deadline' }, 'deadline'],
    [{ signal: 'SIGABRT', stderr: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory', killedFor: null }, 'memory'],
    [{ signal: 'SIGTRAP', stderr: '# Fatal error in , line 0\n# Check failed: (result.ptr) != nullptr.', killedFor: null }, 'memory'],
    [{ signal: 'SIGABRT', stderr: 'Fatal process out of memory: Zone Allocation failed', killedFor: null }, 'memory'],
    [{ signal: 'SIGABRT', stderr: "terminate called after throwing an instance of 'std::bad_alloc'", killedFor: null }, 'memory'],
    [{ signal: 'SIGKILL', stderr: '', killedFor: null }, 'killed'], // from outside: the kernel under the task's memory pressure, an operator
    [{ signal: 'SIGKILL', stderr: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory', killedFor: null }, 'memory'],
    [{ signal: 'SIGKILL', stderr: '', killedFor: 'discard' }, 'exit'],
    [{ signal: null, stderr: 'Error: boom', killedFor: null }, 'exit'],
  ] as const)('classifies %o as %s', (exit, reason) => {
    expect(classifyChildExit(exit)).toBe(reason);
  });
});

describe('wiki-v2 issue 1032 the child op table', () => {
  const req = (op: string, extra: Record<string, unknown> = {}) => ({ id: 7, op, ...extra }) as unknown as ParseRequest;

  it('test-only ops are registered only under NODE_ENV=test AND the flag', () => {
    const has = (env: NodeJS.ProcessEnv) => TEST_OP_NAMES.filter((op) => op in childOps(env, () => ({})));
    expect(has({ NODE_ENV: 'production', [CONVERTER_TEST_OPS_ENV]: '1' })).toEqual([]);
    expect(has({ NODE_ENV: 'test' })).toEqual([]);
    expect(has({ [CONVERTER_TEST_OPS_ENV]: '1' })).toEqual([]);
    expect(has({ NODE_ENV: 'test', [CONVERTER_TEST_OPS_ENV]: '1' })).toEqual([...TEST_OP_NAMES]);
    expect(testOpsEnabled({ NODE_ENV: 'development', [CONVERTER_TEST_OPS_ENV]: '1' })).toBe(false);
  });

  it('an unknown op, or a prototype key, is invalid', async () => {
    const ops = childOps({}, () => ({}));
    await expect(dispatch(ops, req('nope'))).resolves.toEqual({ id: 7, ok: false, reason: 'invalid' });
    await expect(dispatch(ops, req('constructor'))).resolves.toEqual({ id: 7, ok: false, reason: 'invalid' });
  });

  it('an import op: a missing module answers unavailable (503, once reported); a present one dispatches, its throws classified', async () => {
    const reported: string[] = [];
    const missing = childOps({}, (p) => {
      throw Object.assign(new Error(`Cannot find module '${p}'`), { code: 'MODULE_NOT_FOUND' });
    }, (l) => reported.push(l));
    await expect(dispatch(missing, req('import-format'))).resolves.toEqual({ id: 7, ok: false, reason: 'unavailable' });
    await expect(dispatch(missing, req('import-attachments'))).resolves.toEqual({ id: 7, ok: false, reason: 'unavailable' });
    expect(reported).toEqual(['CONVERTER_OP_MODULE_MISSING module=import-prepass code=MODULE_NOT_FOUND']);

    let loads = 0;
    const present = childOps({}, () => {
      loads++;
      return {
        IMPORT_PREPASS_OPS: {
          'import-format': (r: { payload: { html: string } }) => ({ ok: true, result: r.payload.html.toUpperCase() }),
          'import-attachments': () => {
            throw new RangeError('Maximum call stack size exceeded');
          },
        },
      };
    });
    await expect(dispatch(present, req('import-format', { payload: { html: 'ab' } }))).resolves.toEqual({ id: 7, ok: true, result: 'AB' });
    await expect(dispatch(present, req('import-attachments'))).resolves.toEqual({ id: 7, ok: false, reason: 'too_complex', detail: 'depth' });
    expect(loads).toBe(1); // required once, lazily
  });

  it('a module without the export answers unavailable', async () => {
    const reported: string[] = [];
    const ops = childOps({}, () => ({}), (l) => reported.push(l));
    await expect(dispatch(ops, req('import-format'))).resolves.toEqual({ id: 7, ok: false, reason: 'unavailable' });
    expect(reported).toEqual(['CONVERTER_OP_MODULE_INVALID module=import-prepass export=IMPORT_PREPASS_OPS']);
  });

  it('a refused allocation inside a conversion is too_complex (memory)', () => {
    expect(classifyThrown(new RangeError('Array buffer allocation failed'))).toEqual({ ok: false, reason: 'too_complex', detail: 'memory' });
    expect(classifyThrown(new RangeError('Invalid string length'))).toEqual({ ok: false, reason: 'too_complex', detail: 'chars' });
    expect(classifyThrown(new Error('nope'))).toEqual({ ok: false, reason: 'invalid' });
  });
});
