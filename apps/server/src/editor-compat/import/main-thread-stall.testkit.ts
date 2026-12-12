/**
 * Main-thread stall measurement for timing-budget specs (test-only, `.testkit.ts`; wiki-v2 #1119).
 *
 * A loop gap's wall-clock time also counts the time this thread was runnable but waiting for a CPU: another process on
 * a shared or loaded host, the engine's own converter child and threads, or a CPU quota. A stall here is the
 * wall-clock time minus that run-queue wait: field 2 of /proc/thread-self/schedstat, the CALLING thread (/proc/self
 * is the thread-group leader, not a worker thread). Synchronous CPU, synchronous I/O, sleeps and waits
 * (Atomics.wait, futexes) and garbage collection still count: the thread is running or sleeping then, not waiting in
 * the run queue. Hypervisor steal also still counts (the guest kernel sees the thread as running). Linux only: it
 * throws rather than fall back to wall-clock time.
 */
import { readFileSync } from 'node:fs';
import { PerformanceObserver } from 'node:perf_hooks';

const SCHEDSTAT = '/proc/thread-self/schedstat';

/**
 * Whether stalls can be measured here. Off Linux a spec skips its stall cases, saying why (`STALL_SKIP_REASON`); on
 * Linux a missing schedstat still fails loudly, so a CI runner can never skip them silently.
 */
export const STALL_MEASURABLE = process.platform === 'linux';
export const STALL_SKIP_REASON = `the main-thread stall cases are skipped on ${process.platform}: they read Linux per-thread schedstat`;

/**
 * The raw wall-clock bound beside every stall budget: a wedge fails even were the run-queue figure wrong. 2.5× the
 * 400 ms raw bound these budgets had before, and ~4× the slowest CI runner's largest raw gap in the import harness
 * (~245 ms: 2.46× the ~100 ms measured on a fast runner, wiki-v2 #1119), so that runner's own descheduling is not a
 * failure.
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
  /** Garbage-collection pauses that overlap the gap (a kept gap from a live monitor only). */
  gcMs?: number;
  /** The clock at the gap's end. */
  endMs: number;
  note?: string;
}

export interface StallReport {
  maxStallMs: number;
  /** The gaps whose wall-clock time exceeded `keepOverMs`, in order. */
  gaps: LoopGap[];
}

/**
 * Samples the event loop every `intervalMs` until `stop()`, which takes a last sample, so the gaps cover the whole
 * window even if the timer never fired. `note` annotates each kept gap; `probe` replaces the live clock and schedstat
 * in the kit's own spec (and turns off the GC attribution, which reads the live process).
 */
export function startStallMonitor(opts: { intervalMs?: number; keepOverMs?: number; note?: () => string; probe?: StallProbe } = {}): { stop(): StallReport } {
  const { intervalMs = 10, keepOverMs = 100, note, probe = LIVE_PROBE } = opts;
  const report: StallReport = { maxStallMs: 0, gaps: [] };
  const gcs: Array<{ start: number; end: number }> = [];
  const gcObserver = probe === LIVE_PROBE ? new PerformanceObserver((list) => collectGc(list.getEntries())) : undefined;
  const collectGc = (entries: Array<{ startTime: number; duration: number }>) => {
    for (const e of entries) gcs.push({ start: e.startTime, end: e.startTime + e.duration });
  };
  gcObserver?.observe({ entryTypes: ['gc'] });
  let last = readPair(probe);
  const sample = () => {
    const cur = readPair(probe);
    const wallMs = cur.nowMs - last.nowMs;
    const runqMs = (cur.runqNs - last.runqNs) / 1e6;
    const cpuMs = (cur.cpuNs - last.cpuNs) / 1e6;
    const gap: LoopGap = { wallMs, runqMs, stallMs: Math.max(0, wallMs - runqMs), cpuMs, endMs: cur.nowMs };
    report.maxStallMs = Math.max(report.maxStallMs, gap.stallMs);
    if (gap.wallMs > keepOverMs) report.gaps.push(note ? { ...gap, note: note() } : gap);
    last = cur;
  };
  const timer = setInterval(sample, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      sample();
      if (gcObserver) {
        collectGc(gcObserver.takeRecords());
        gcObserver.disconnect();
        for (const g of report.gaps) {
          const from = g.endMs - g.wallMs;
          g.gcMs = gcs.reduce((sum, c) => sum + Math.max(0, Math.min(c.end, g.endMs) - Math.max(c.start, from)), 0);
        }
      }
      return report;
    },
  };
}

export function describeGap(g: LoopGap): string {
  const gc = g.gcMs === undefined ? '' : `, GC ${Math.round(g.gcMs)} ms`;
  return `${Math.round(g.wallMs)} ms gap (run-queue wait ${Math.round(g.runqMs)} ms, stall ${Math.round(g.stallMs)} ms: on CPU ${Math.round(g.cpuMs)} ms${gc}) ending at +${Math.round(g.endMs)} ms${g.note ? `, ${g.note}` : ''}`;
}
