/**
 * wiki-v2 issue 1032 — the engine side of one converter child process: how it is launched, and how its death is read.
 * Fork-owned; the pool that schedules work onto these children is content-parse.service.ts.
 *
 * Launch: `bash -c 'ulimit -d "$1" 2>/dev/null; shift; exec "$@"' ccc-converter <cap KiB> <node> --max-old-space-size=…
 * --stack-size=… <entry>`. The values travel as positional parameters, never spliced into the script, so nothing is
 * quoted by hand. `exec` keeps the pid and the IPC channel (an inherited fd + env), so the engine talks to node itself.
 * A failed `ulimit` does not stop the launch: the child's boot canary reports it (on Linux), and the pool then refuses
 * import-class work while editing carries on. (macOS cannot lower RLIMIT_DATA at all: dev only, never checked.)
 * Its environment is a closed allowlist (`CONVERTER_ENV_ALLOWLIST`), never the engine's: no credential reaches it.
 *
 * Death: the engine pipes the child's stderr, keeps its head and tail (bounded), forwards it line by line to the log
 * (bounded), and classifies an exit it did not order as `memory` (a V8 or allocator memory-limit signature), `killed`
 * (a SIGKILL nobody here sent, with no such signature: the kernel ending it under the task's memory pressure, which
 * `oom_score_adj` 1000 points at the child, or an operator; with the data cap in force the child alone cannot cause
 * that, so it is not the input's doing) or `exit`. A deadline kill is `deadline`.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import type { ChildMessage, ParseRequest, RlimitCanary } from './content-parse.worker';
import { CONVERTER_DATA_CAP_ENV, CONVERTER_TEST_OPS_ENV } from './converter-protocol';

/**
 * V8's stack limit for the child, in KiB: the main thread's own default (984). The worker thread before wiki-v2 issue 1032 had a
 * 1 MiB thread stack for the same reason: nesting that overflows the main thread fails fast (→ 422 `depth`) instead
 * of recursing deeper into parse work that grows with the square of the depth.
 */
export const CONVERTER_STACK_KB = 984;

/** The launch script. `$1` is the cap in KiB; the rest is the node command line. */
export const CONVERTER_SHELL = 'ulimit -d "$1" 2>/dev/null; shift; exec "$@"';

export interface ConverterLaunch {
  /** Absolute path of the child entry module. */
  entry: string;
  /** The child's V8 old space, in MiB. */
  memoryMb: number;
  /** The child's kernel data cap (RLIMIT_DATA), in MiB. */
  dataCapMb: number;
  /** Node flags before the entry (ts-node's `-r` when running from sources). */
  nodeArgs?: readonly string[];
  /** Added to the child's environment, after the allowlisted engine variables (`converterEnv`). */
  env?: NodeJS.ProcessEnv;
}

/** bash's argv for one launch (exported for the specs). */
export function converterArgv(launch: ConverterLaunch): string[] {
  return [
    '-c',
    CONVERTER_SHELL,
    'ccc-converter',
    String(Math.floor(launch.dataCapMb * 1024)),
    process.execPath,
    `--max-old-space-size=${launch.memoryMb}`,
    `--stack-size=${CONVERTER_STACK_KB}`,
    ...(launch.nodeArgs ?? []),
    launch.entry,
  ];
}

/**
 * The engine variables a converter child inherits, and nothing else (wiki-v2 issue 1032). The child converts untrusted
 * content and needs no configuration: never the engine's credentials (APP_SECRET, DATABASE_URL, REDIS_URL, AWS_*,
 * SES_*, …), never NODE_OPTIONS (its own flags are on its command line; a `--require` there would run in it), and never
 * BASH_ENV or exported shell functions (bash would read them before `exec`). Closed list: a new variable stays out until
 * it is added here.
 *   - PATH: `spawn('bash')` looks bash up in the child's PATH.
 *   - NODE_ENV: the child's libraries read it, and the test-only ops are gated on it.
 *   - TZ, LANG, LANGUAGE, LC_ALL, LC_CTYPE: dates and text the same in the child as in the engine.
 * Node adds the IPC channel's own variables (NODE_CHANNEL_FD, NODE_CHANNEL_SERIALIZATION_MODE) at spawn.
 */
export const CONVERTER_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  'PATH',
  'NODE_ENV',
  'TZ',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
]);

/**
 * The child's environment: the allowlisted engine variables (above), the configured cap, then the launch's own
 * (`launch.env`: ts-node's project when running from sources, a spec's fixture mode). Test ops only under NODE_ENV=test.
 */
export function converterEnv(launch: ConverterLaunch, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of CONVERTER_ENV_ALLOWLIST) if (base[name] !== undefined) env[name] = base[name];
  env[CONVERTER_DATA_CAP_ENV] = String(Math.floor(launch.dataCapMb * 1024) * 1024);
  Object.assign(env, launch.env);
  if (env.NODE_ENV !== 'test') delete env[CONVERTER_TEST_OPS_ENV];
  return env;
}

/** Start one converter child. stdout goes to the engine's (the child prints nothing itself); stderr is read. */
export function launchConverter(launch: ConverterLaunch): ChildProcess {
  return spawn('bash', converterArgv(launch), {
    stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
    serialization: 'advanced',
    env: converterEnv(launch),
  });
}

export type ChildExitReason = 'memory' | 'deadline' | 'killed' | 'exit';

/** Stderr signatures of a memory death: V8's heap-limit exit, an allocation the data cap refused inside V8, the allocator's. */
export const MEMORY_DEATH_SIGNATURES: readonly RegExp[] = [
  /JavaScript heap out of memory/i,
  /Check failed: \(result\.ptr\) != nullptr/,
  /Zone Allocation failed/i,
  /out of memory/i,
  /std::bad_alloc/,
];

/** Why a child exited. `killedFor` is what the engine itself ordered (a deadline kill), if anything. */
export function classifyChildExit(exit: {
  signal: NodeJS.Signals | null;
  stderr: string;
  killedFor: 'deadline' | 'discard' | 'close' | null;
}): ChildExitReason {
  if (exit.killedFor === 'deadline') return 'deadline';
  if (MEMORY_DEATH_SIGNATURES.some((re) => re.test(exit.stderr))) return 'memory';
  // A SIGKILL the engine did not send, with no memory-limit signature: from outside the child (the kernel under the
  // task's memory pressure, oom_score_adj 1000 making the child its first pick; an operator). Not the input's doing.
  if (exit.signal === 'SIGKILL' && exit.killedFor === null) return 'killed';
  return 'exit';
}

/** Who a child was working for when it ended (the exit attribution, and the log line). */
export interface ChildInflight {
  op: string;
  principal: string;
  cls: 'edit' | 'import';
}

export interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: ChildExitReason;
  /** Ended by the engine on purpose (shutdown): not an abnormal exit. */
  retired: boolean;
  /** The request in flight when it ended (or the one it was killed for), if any. */
  blame: ChildInflight | null;
}

const STDERR_HEAD = 4 * 1024;
const STDERR_TAIL = 8 * 1024;
const STDERR_LOG_LINES = 64;
const STDERR_LINE_CHARS = 400;
/** How long an exit waits for the rest of stderr (its signature) before it is classified anyway. */
const STDERR_DRAIN_MS = 250;

/** One converter child, from launch to exit. The pool owns the lifecycle; this only observes and kills. */
export class ConverterChild {
  readonly pid: number | undefined;
  /** Its ready message arrived (and `canary` holds its report). */
  isReady = false;
  canary: RlimitCanary | null = null;
  /** The process has exited (or never started). */
  dead = false;
  /** Ended on purpose by the engine: its exit is not logged as abnormal. */
  retired = false;
  killedFor: 'deadline' | 'discard' | 'close' | null = null;
  /** The request it is working on. */
  inflight: ChildInflight | null = null;
  /** The request it was killed for (kept after `inflight` is cleared). */
  private killedInflight: ChildInflight | null = null;
  /** Settles once it has loaded (set by the pool). */
  ready!: Promise<ConverterChild>;
  /** Resolves once it has exited and its stderr is read (or the drain timed out). Never rejects. */
  readonly exited: Promise<ChildExit>;
  private exitInfo: ChildExit | null = null;
  /** Called once with the exit (`onExit`): a request unsubscribes when it settles, so nothing it holds outlives it. */
  private readonly exitListeners = new Set<(exit: ChildExit) => void>();
  private head = '';
  private tail = '';
  private partial = '';
  private logged = 0;

  constructor(
    readonly proc: ChildProcess,
    private readonly forward: (line: string) => void,
  ) {
    this.pid = proc.pid;
    const stderr = proc.stderr;
    let stderrDone: Promise<void> = Promise.resolve();
    if (stderr) {
      stderr.setEncoding('utf8');
      stderr.on('data', (chunk: string) => this.read(chunk));
      stderrDone = new Promise<void>((resolve) => {
        stderr.once('close', resolve);
        stderr.once('error', () => resolve());
      });
      (stderr as unknown as { unref?: () => void }).unref?.();
    }
    this.exited = new Promise<ChildExit>((resolve) => {
      let settled = false;
      const done = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        this.dead = true;
        this.isReady = false;
        let timer: NodeJS.Timeout | undefined;
        const drained = new Promise<void>((r) => {
          timer = setTimeout(r, STDERR_DRAIN_MS);
        });
        void Promise.race([stderrDone, drained]).then(() => {
          clearTimeout(timer);
          if (this.partial) this.emitLine(this.partial);
          this.partial = '';
          const exit: ChildExit = {
            code,
            signal,
            reason: classifyChildExit({ signal, stderr: `${this.head}\n${this.tail}`, killedFor: this.killedFor }),
            retired: this.retired,
            blame: this.inflight ?? this.killedInflight,
          };
          this.exitInfo = exit;
          const listeners = [...this.exitListeners];
          this.exitListeners.clear();
          for (const listener of listeners) listener(exit);
          resolve(exit);
        });
      };
      proc.once('exit', (code, signal) => done(code, signal));
      // A spawn failure (no bash) emits 'error' and may never emit 'exit'. A running child's 'error' (a failed kill)
      // is not its end: its 'exit' is.
      proc.once('error', () => {
        if (proc.pid === undefined) done(null, null);
      });
    });
    proc.on('error', () => undefined); // never an uncaught 'error'
    this.unref();
  }

  /** Call `listener` once with the exit (at once, asynchronously, if it has already exited). Returns an unsubscribe. */
  onExit(listener: (exit: ChildExit) => void): () => void {
    const info = this.exitInfo;
    if (info) {
      queueMicrotask(() => listener(info));
      return () => undefined;
    }
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /** Send one request; `onError` if the channel refuses it (the child is gone). */
  send(req: ParseRequest, onError: (err: Error) => void): void {
    try {
      this.proc.send(req, (err) => {
        if (err) onError(err);
      });
    } catch (err) {
      onError(err as Error);
    }
  }

  /** wiki-v2 issue 1055: only an object reaches `listener`; a message that is not an object is ignored. */
  onMessage(listener: (m: ChildMessage) => void): () => void {
    const onlyObjects = (m: unknown) => {
      if (m !== null && typeof m === 'object') listener(m as ChildMessage);
    };
    this.proc.on('message', onlyObjects);
    return () => this.proc.off('message', onlyObjects);
  }

  /** SIGKILL it (once), recording why. A deadline kill keeps the request it was killed for, for the exit's blame. */
  kill(why: 'deadline' | 'discard' | 'close'): void {
    if (this.killedFor === null) this.killedFor = why;
    if (why === 'deadline' && this.inflight) this.killedInflight = this.inflight;
    if (why === 'close') this.retired = true;
    if (this.dead) return;
    try {
      this.proc.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }

  /** An idle child never holds the engine's event loop open. */
  unref(): void {
    this.proc.unref();
    (this.proc as unknown as { channel?: { unref?: () => void } }).channel?.unref?.();
  }

  private read(chunk: string): void {
    if (this.head.length < STDERR_HEAD) this.head += chunk.slice(0, STDERR_HEAD - this.head.length);
    this.tail = (this.tail + chunk).slice(-STDERR_TAIL);
    const lines = (this.partial + chunk).split('\n');
    this.partial = lines.pop() ?? '';
    if (this.partial.length > STDERR_LINE_CHARS) {
      this.emitLine(this.partial);
      this.partial = '';
    }
    for (const line of lines) this.emitLine(line);
  }

  private emitLine(line: string): void {
    const text = line.trimEnd();
    if (!text || this.logged >= STDERR_LOG_LINES) return;
    this.logged++;
    const cut = text.slice(0, STDERR_LINE_CHARS);
    this.forward(this.logged === STDERR_LOG_LINES ? `${cut} [further stderr not logged]` : cut);
  }
}
