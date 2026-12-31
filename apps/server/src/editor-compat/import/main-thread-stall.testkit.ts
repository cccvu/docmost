/**
 * Main-thread stall measurement for timing-budget specs (test-only, `.testkit.ts`; wiki-v2 #1119).
 *
 * A loop gap's wall-clock time also counts the time this thread was runnable but waiting for a CPU: another process on
 * a shared or loaded host, the engine's own converter child and threads, or a CPU quota. A stall here is the
 * wall-clock time minus that run-queue wait: field 2 of /proc/thread-self/schedstat, the CALLING thread (/proc/self
 * is the thread-group leader, not a worker thread). Synchronous CPU, synchronous I/O, sleeps and waits
 * (Atomics.wait, futexes) still count: the thread is running or sleeping then, not waiting in the run queue.
 * Hypervisor steal also still counts (the guest kernel sees the thread as running). Linux only: it throws rather than
 * fall back to wall-clock time.
 *
 * A garbage-collection pause is no part of a gap's own work, so a v8 GC profiler runs per gap and each gap carries
 * bounds on its work, as the collab live-cost check's `workBounds` does (work-clock.ts, wiki-v2 #1743): at most the
 * stall minus the part of the pause outside the run-queue wait, at least the stall minus the whole pause, and no lower
 * bound after a major GC (its main-thread work is not all reported). A budget passes on the upper bound, fails on the
 * lower one, and is re-measured while they straddle it (`withinStallBudget`).
 */
import { readFileSync } from 'node:fs';
import { type GcMeter, realWorkSources, workBounds } from '../../authz/collab-ingress/work-clock';

const SCHEDSTAT = '/proc/thread-self/schedstat';

/**
 * Whether stalls can be measured here. Off Linux a spec skips its stall cases, saying why (`STALL_SKIP_REASON`); on
 * Linux a missing schedstat still fails loudly, so a CI runner can never skip them silently.
 */
export const STALL_MEASURABLE = process.platform === 'linux';
export const STALL_SKIP_REASON = `the main-thread stall cases are skipped on ${process.platform}: they read Linux per-thread schedstat`;

/**
 * The raw wall-clock bound beside every stall budget: a wedge fails even were the run-queue figure wrong, and the slowest
 * CI runner's own descheduling does not (calibration: wiki-v2 #1119).
 */
export const RAW_WALL_BACKSTOP_MS = 1_000;

/** Parses a schedstat line into this thread's on-CPU time and run-queue wait, in ns. Throws on any other shape. */
export function parseSchedstat(text: string, source = SCHEDSTAT): { cpuNs: number; runqNs: number } {
  const fields = text.trim().split(/\s+/);
  const [cpuNs, runqNs, slices] = fields.map(Number);
  // "0 0 0" is the kernel's answer with scheduler statistics off: a thread reading this has run at least once
  if (fields.length !== 3 || ![cpuNs, runqNs, slices].every((n) => Number.isSafeInteger(n) && n >= 0) || slices === 0) {
    throw new Error(`main-thread stall: ${source} reads "${text.trim()}", not "<cpu ns> <run-queue ns> <slices>" with slices > 0`);
  }
  return { cpuNs, runqNs };
}

/** This thread's on-CPU time and run-queue wait, in ns. Throws when the kernel does not report them. */
export function readThreadSchedstat(path = SCHEDSTAT): { cpuNs: number; runqNs: number } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`main-thread stall: cannot read ${path} (${(err as Error).message}); this measurement needs Linux per-thread schedstat and never falls back to wall-clock time`);
  }
  return parseSchedstat(text, path);
}

/** What a monitor reads: a monotonic clock in ms and this thread's cumulative on-CPU time and run-queue wait in ns. */
export interface StallProbe {
  nowMs(): number;
  sched(): { cpuNs: number; runqNs: number };
}

const LIVE_PROBE: StallProbe = { nowMs: () => performance.now(), sched: () => readThreadSchedstat() };

/** A read pair whose clock moved more than this around the schedstat read is retried. */
export const PAIR_WINDOW_MS = 1;
const PAIR_TRIES = 5;

/**
 * Reads the clock on both sides of the run-queue read, so a deschedule between the two reads is not charged to one
 * gap and refunded in the next; retried while the window is over PAIR_WINDOW_MS. After PAIR_TRIES the last pair
 * stands: a wait inside its window is then charged to this gap and refunded to the next one, which can understate
 * that gap's stall by up to the same wait (the raw wall-clock bound still applies to it).
 */
function readPair(probe: StallProbe): { nowMs: number; cpuNs: number; runqNs: number } {
  let pair = { nowMs: 0, cpuNs: 0, runqNs: 0 };
  for (let i = 0; i < PAIR_TRIES; i++) {
    const before = probe.nowMs();
    const { cpuNs, runqNs } = probe.sched();
    const after = probe.nowMs();
    pair = { nowMs: after, cpuNs, runqNs };
    if (after - before <= PAIR_WINDOW_MS) break;
  }
  return pair;
}

export interface LoopGap {
  wallMs: number;
  runqMs: number;
  /** wallMs − runqMs: the time this thread held (ran or blocked), not counting waits for a CPU. */
  stallMs: number;
  /** This thread's on-CPU time in the gap; stallMs − cpuMs is the time it was blocked (I/O, a lock, a GC helper). */
  cpuMs: number;
  /** Garbage-collection pauses inside the gap, as its meter saw them (0 with no meter). */
  gcMs: number;
  /** Whether the meter saw a major (non-young) GC event in the gap. */
  majorGc: boolean;
  /** At most this much of the stall was the gap's own work: stallMs − max(0, gcMs − runqMs). */
  workHiMs: number;
  /** At least this much: stallMs − gcMs, or 0 when the gap saw a major GC. */
  workLoMs: number;
  /** The clock at the gap's end. */
  endMs: number;
  note?: string;
}

export interface StallReport {
  /** The largest raw stall. */
  maxStallMs: number;
  /** The largest upper bound on a gap's own work. */
  maxWorkHiMs: number;
  /** The largest lower bound on a gap's own work. */
  maxWorkLoMs: number;
  /** The gaps whose wall-clock time exceeded `keepOverMs`, in order. */
  gaps: LoopGap[];
}

/** A gap's work bounds from its stall, run-queue wait and GC pauses (all ms), by `workBounds`: run-queue wait that overlaps a pause is never subtracted twice. */
export function gapWorkBounds(stallMs: number, runqMs: number, gcMs: number, majorGc: boolean): { workHiMs: number; workLoMs: number } {
  // the stall plays the CPU span and the run-queue wait the window's wait; the one meter sits inside the read pair, so
  // its pauses are both the outer and the inner total
  const { lo, hi } = workBounds(stallMs, stallMs + Math.max(0, runqMs), gcMs, gcMs, majorGc);
  return { workHiMs: hi, workLoMs: lo };
}

/**
 * Samples the event loop every `intervalMs` until `stop()`, which takes a last sample, so the gaps cover the whole
 * window even if the timer never fired. `note` annotates each kept gap; `probe` replaces the live clock and schedstat
 * in the kit's own specs; `gcMeter` (default: v8's GC profiler with the live probe, none with a scripted one) is
 * started after each read pair and stopped before the next, so each gap's pauses are its own.
 */
export function startStallMonitor(
  opts: { intervalMs?: number; keepOverMs?: number; note?: () => string; probe?: StallProbe; gcMeter?: GcMeter | null } = {},
): { stop(): StallReport } {
  const { intervalMs = 10, keepOverMs = 100, note, probe = LIVE_PROBE } = opts;
  const meter = opts.gcMeter !== undefined ? opts.gcMeter : opts.probe ? null : (realWorkSources.gcMeter?.() ?? null);
  const report: StallReport = { maxStallMs: 0, maxWorkHiMs: 0, maxWorkLoMs: 0, gaps: [] };
  let last = readPair(probe);
  meter?.start();
  const sample = (restart: boolean) => {
    const gc = meter ? meter.stop() : { ms: 0, major: false };
    const cur = readPair(probe);
    if (restart) meter?.start();
    const wallMs = cur.nowMs - last.nowMs;
    const runqMs = (cur.runqNs - last.runqNs) / 1e6;
    const cpuMs = (cur.cpuNs - last.cpuNs) / 1e6;
    const stallMs = Math.max(0, wallMs - runqMs);
    const gap: LoopGap = { wallMs, runqMs, stallMs, cpuMs, gcMs: gc.ms, majorGc: gc.major, ...gapWorkBounds(stallMs, runqMs, gc.ms, gc.major), endMs: cur.nowMs };
    report.maxStallMs = Math.max(report.maxStallMs, gap.stallMs);
    report.maxWorkHiMs = Math.max(report.maxWorkHiMs, gap.workHiMs);
    report.maxWorkLoMs = Math.max(report.maxWorkLoMs, gap.workLoMs);
    if (gap.wallMs > keepOverMs) report.gaps.push(note ? { ...gap, note: note() } : gap);
    last = cur;
  };
  const timer = setInterval(() => sample(true), intervalMs);
  return {
    stop() {
      clearInterval(timer);
      sample(false);
      return report;
    },
  };
}

const ms = (n: number) => Math.round(n);

export function describeGap(g: LoopGap): string {
  return (
    `${ms(g.wallMs)} ms gap (run-queue wait ${ms(g.runqMs)} ms, stall ${ms(g.stallMs)} ms: on CPU ${ms(g.cpuMs)} ms, ` +
    `${g.gcMs > 0 || g.majorGc ? `GC ${ms(g.gcMs)} ms ${g.majorGc ? 'major' : 'young'}` : 'no GC'}, work ${ms(g.workLoMs)}–${ms(g.workHiMs)} ms) ending at +${ms(g.endMs)} ms${g.note ? `, ${g.note}` : ''}`
  );
}

export type StallVerdict = 'pass' | 'fail' | 'undecided';

/** 'pass' when no gap's work can reach the budget, 'fail' when some gap's work surely did, else 'undecided'. */
export function stallBudgetVerdict(r: Pick<StallReport, 'maxWorkHiMs' | 'maxWorkLoMs'>, budgetMs: number): StallVerdict {
  if (r.maxWorkHiMs < budgetMs) return 'pass';
  return r.maxWorkLoMs >= budgetMs ? 'fail' : 'undecided';
}

export const WITHIN_BUDGET = 'within budget';

const bounds = (r: StallReport) => `work at most ${ms(r.maxWorkHiMs)} ms, at least ${ms(r.maxWorkLoMs)} ms, raw stall ${ms(r.maxStallMs)} ms`;

/**
 * Measures until a verdict: `WITHIN_BUDGET` on the first pass; on a fail, or after `attempts` undecided measurements, a
 * message listing every attempt and its gaps. Each undecided attempt logs one `STALL_UNDECIDED` line. `measure` must
 * redo the work from scratch (a cached result would make a retry vacuous).
 */
export async function withinStallBudget(
  measure: () => StallReport | Promise<StallReport>,
  budgetMs: number,
  attempts = 3,
  log: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Promise<string> {
  if (!(Number.isInteger(attempts) && attempts >= 1)) throw new Error(`withinStallBudget: attempts must be a positive integer, got ${attempts}`);
  const seen: Array<{ verdict: StallVerdict; report: StallReport }> = [];
  for (let i = 1; i <= attempts; i++) {
    const report = await measure();
    const verdict = stallBudgetVerdict(report, budgetMs);
    seen.push({ verdict, report });
    if (verdict === 'pass') return WITHIN_BUDGET;
    if (verdict === 'fail') break;
    log(`STALL_UNDECIDED attempt ${i} of ${attempts}: budget ${ms(budgetMs)} ms, ${bounds(report)}`);
  }
  const head =
    seen[seen.length - 1].verdict === 'fail'
      ? `over budget ${ms(budgetMs)} ms on attempt ${seen.length} of ${attempts}:`
      : `over budget ${ms(budgetMs)} ms: undecided on all ${attempts} attempts:`;
  return [head, ...seen.flatMap(({ verdict, report }, i) => [`attempt ${i + 1} ${verdict}: ${bounds(report)}`, ...report.gaps.map((g) => `  ${describeGap(g)}`)])].join('\n');
}
