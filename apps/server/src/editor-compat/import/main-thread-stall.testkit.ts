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

const SCHEDSTAT = '/proc/thread-self/schedstat';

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

/** What a monitor reads: a monotonic clock in ms and this thread's cumulative run-queue wait in ns. */
export interface StallProbe {
  nowMs(): number;
  runqNs(): number;
}

const LIVE_PROBE: StallProbe = { nowMs: () => performance.now(), runqNs: () => readThreadSchedstat().runqNs };

/** A read pair whose clock moved more than this around the schedstat read is retried. */
export const PAIR_WINDOW_MS = 1;
const PAIR_TRIES = 5;

/**
 * Reads the clock on both sides of the run-queue read, so a deschedule between the two reads is not charged to one
 * gap and refunded in the next; retried while the window is over PAIR_WINDOW_MS. After PAIR_TRIES the last pair
 * stands: a wait inside its window is then charged to this gap and refunded to the next one, which can understate
 * that gap's stall by up to the same wait (the raw wall-clock bound still applies to it).
 */
function readPair(probe: StallProbe): { nowMs: number; runqNs: number } {
  let pair = { nowMs: 0, runqNs: 0 };
  for (let i = 0; i < PAIR_TRIES; i++) {
    const before = probe.nowMs();
    const runqNs = probe.runqNs();
    const after = probe.nowMs();
    pair = { nowMs: after, runqNs };
    if (after - before <= PAIR_WINDOW_MS) break;
  }
  return pair;
}

export interface LoopGap {
  wallMs: number;
  runqMs: number;
  /** wallMs − runqMs: the time this thread held (ran or blocked), not counting waits for a CPU. */
  stallMs: number;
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
 * in the kit's own spec.
 */
export function startStallMonitor(opts: { intervalMs?: number; keepOverMs?: number; note?: () => string; probe?: StallProbe } = {}): { stop(): StallReport } {
  const { intervalMs = 10, keepOverMs = 100, note, probe = LIVE_PROBE } = opts;
  const report: StallReport = { maxStallMs: 0, gaps: [] };
  let last = readPair(probe);
  const sample = () => {
    const cur = readPair(probe);
    const wallMs = cur.nowMs - last.nowMs;
    const runqMs = (cur.runqNs - last.runqNs) / 1e6;
    const gap: LoopGap = { wallMs, runqMs, stallMs: Math.max(0, wallMs - runqMs), endMs: cur.nowMs };
    report.maxStallMs = Math.max(report.maxStallMs, gap.stallMs);
    if (gap.wallMs > keepOverMs) report.gaps.push(note ? { ...gap, note: note() } : gap);
    last = cur;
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
