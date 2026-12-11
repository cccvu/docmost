/**
 * Main-thread stall measurement for timing-budget specs (test-only, `.testkit.ts`; wiki-v2 #1119).
 *
 * A loop gap's wall-clock time also counts the time this thread was runnable but waiting for a CPU, which on a shared
 * or loaded host adds the same deschedule to every case in flight. A stall here is the wall-clock time minus that
 * run-queue wait: field 2 of /proc/thread-self/schedstat, the CALLING thread (/proc/self is the thread-group leader,
 * not a worker thread). Synchronous CPU, synchronous I/O, sleeps and waits (Atomics.wait, futexes) and garbage
 * collection still count: the thread is running or sleeping then, not waiting in the run queue. Linux only: it throws
 * rather than fall back to wall-clock time.
 */
import { readFileSync } from 'node:fs';

const SCHEDSTAT = '/proc/thread-self/schedstat';

/** This thread's on-CPU time and run-queue wait, in ns. Throws when the kernel does not report them. */
export function readThreadSchedstat(): { cpuNs: number; runqNs: number } {
  let text: string;
  try {
    text = readFileSync(SCHEDSTAT, 'utf8');
  } catch (err) {
    throw new Error(`main-thread stall: cannot read ${SCHEDSTAT} (${(err as Error).message}); this measurement needs Linux per-thread schedstat and never falls back to wall-clock time`);
  }
  const fields = text.trim().split(/\s+/);
  const [cpuNs, runqNs, slices] = fields.map(Number);
  // "0 0 0" is the kernel's answer with scheduler statistics off: a thread reading this has run at least once
  if (fields.length !== 3 || ![cpuNs, runqNs, slices].every((n) => Number.isSafeInteger(n) && n >= 0) || slices === 0) {
    throw new Error(`main-thread stall: ${SCHEDSTAT} reads "${text.trim()}", not "<cpu ns> <run-queue ns> <slices>" with slices > 0`);
  }
  return { cpuNs, runqNs };
}

export interface Hold {
  wallMs: number;
  runqMs: number;
  /** wallMs − runqMs: the time this thread held (ran or blocked), not counting waits for a CPU. */
  stallMs: number;
}

export interface LoopGap extends Hold {
  /** performance.now() at the gap's end. */
  endMs: number;
  note?: string;
}

function hold(wallMs: number, runqNs: number): Hold {
  const runqMs = runqNs / 1e6;
  return { wallMs, runqMs, stallMs: Math.max(0, wallMs - runqMs) };
}

/** A synchronous block's hold. */
export function measureHold(fn: () => unknown): Hold {
  const runq0 = readThreadSchedstat().runqNs;
  const t0 = performance.now();
  fn();
  const t1 = performance.now();
  return hold(t1 - t0, readThreadSchedstat().runqNs - runq0);
}

export interface StallReport {
  maxStallMs: number;
  /** The gaps whose wall-clock time exceeded `keepOverMs`, in order. */
  gaps: LoopGap[];
}

/**
 * Samples the event loop every `intervalMs` until `stop()`, which takes a last sample, so the gaps cover the whole
 * window even if the timer never fired. `note` annotates each kept gap.
 */
export function startStallMonitor(opts: { intervalMs?: number; keepOverMs?: number; note?: () => string } = {}): { stop(): StallReport } {
  const { intervalMs = 10, keepOverMs = 100, note } = opts;
  const report: StallReport = { maxStallMs: 0, gaps: [] };
  let lastRunq = readThreadSchedstat().runqNs;
  let last = performance.now();
  const sample = () => {
    const runq = readThreadSchedstat().runqNs;
    const now = performance.now();
    const gap: LoopGap = { endMs: now, ...hold(now - last, runq - lastRunq) };
    report.maxStallMs = Math.max(report.maxStallMs, gap.stallMs);
    if (gap.wallMs > keepOverMs) report.gaps.push(note ? { ...gap, note: note() } : gap);
    lastRunq = runq;
    last = now;
  };
  const timer = setInterval(sample, intervalMs);
  return {
    stop() {
      clearInterval(timer);
      sample();
      return report;
    },
  };
}

export function describeGap(g: LoopGap): string {
  return `${Math.round(g.wallMs)} ms gap (run-queue wait ${Math.round(g.runqMs)} ms, stall ${Math.round(g.stallMs)} ms) ending at +${Math.round(g.endMs)} ms${g.note ? `, ${g.note}` : ''}`;
}
