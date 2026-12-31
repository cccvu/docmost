/**
 * wiki-v2 #1119: the stall kit's arithmetic and its refusals, on a scripted clock and run-queue counter (the live
 * detector cases are in import-main-thread-latency.spec.ts, the GC-netting ones in main-thread-stall.gc.spec.ts).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAIR_WINDOW_MS, parseSchedstat, readThreadSchedstat, STALL_MEASURABLE, STALL_SKIP_REASON, startStallMonitor, type StallProbe } from './main-thread-stall.testkit';

type Read = { ms: number } | { runqMs: number; cpuMs?: number };

/** A probe that returns scripted readings in call order: each sample reads the clock, the counters, the clock. */
function scripted(reads: Read[]): StallProbe {
  const next = () => {
    const r = reads.shift();
    if (!r) throw new Error('probe read past its script');
    return r;
  };
  return {
    nowMs: () => {
      const r = next();
      if (!('ms' in r)) throw new Error(`expected a clock read, got ${JSON.stringify(r)}`);
      return r.ms;
    },
    sched: () => {
      const r = next();
      if (!('runqMs' in r)) throw new Error(`expected a schedstat read, got ${JSON.stringify(r)}`);
      return { cpuNs: (r.cpuMs ?? 0) * 1e6, runqNs: r.runqMs * 1e6 };
    },
  };
}
const pair = (ms: number, runqMs: number, cpuMs = 0): Read[] => [{ ms }, { runqMs, cpuMs }, { ms }];
/** One gap measured by `stop()` alone (the interval never fires inside a synchronous test). */
const oneGap = (reads: Read[]) => startStallMonitor({ intervalMs: 1e9, probe: scripted(reads) }).stop();

describe('wiki-v2 #1119: the stall kit', () => {
  it('a stall is the gap minus the run-queue wait in it, and the gap is reported with both and its CPU time', () => {
    const r = oneGap([...pair(0, 1_000, 2_000), ...pair(600, 1_450, 2_120)]);
    expect(r.maxStallMs).toBeCloseTo(150, 6);
    expect(r.gaps).toEqual([{ wallMs: 600, runqMs: 450, stallMs: 150, cpuMs: 120, gcMs: 0, majorGc: false, workHiMs: 150, workLoMs: 150, endMs: 600 }]);
  });

  it('a gap with no run-queue wait is all stall', () => {
    expect(oneGap([...pair(0, 5), ...pair(450, 5)]).maxStallMs).toBe(450);
  });

  it('keeps only gaps over keepOverMs, annotated by note', () => {
    const quiet = oneGap([...pair(0, 0), ...pair(100, 0)]);
    expect(quiet.gaps).toEqual([]);
    expect(quiet.maxStallMs).toBe(100);
    const noted = startStallMonitor({ intervalMs: 1e9, note: () => 'case A', probe: scripted([...pair(0, 0), ...pair(101, 0)]) }).stop();
    expect(noted.gaps.map((g) => g.note)).toEqual(['case A']);
  });

  it('a deschedule between the counter read and the clock read is re-read, not charged as a stall', () => {
    // the first end-of-gap pair spans 500 ms around the counter read (the thread waited after reading it); the retry
    // sees that wait in the counter
    const r = oneGap([...pair(0, 0), { ms: 100 }, { runqMs: 0 }, { ms: 600 }, ...pair(601, 500)]);
    expect(r.maxStallMs).toBeCloseTo(101, 6);
  });

  it(`a read pair within ${PAIR_WINDOW_MS} ms is taken at once`, () => {
    expect(oneGap([...pair(0, 0), { ms: 200 }, { runqMs: 0 }, { ms: 200 + PAIR_WINDOW_MS }]).maxStallMs).toBe(201);
  });

  it('after five wide pairs the last stands, its window charged to this gap', () => {
    const wide = (ms: number) => [{ ms }, { runqMs: 0 }, { ms: ms + 50 }];
    const r = oneGap([...pair(0, 0), ...wide(10), ...wide(70), ...wide(130), ...wide(190), ...wide(250)]);
    expect(r.maxStallMs).toBe(300);
  });

  it('parses a schedstat line, and refuses every other shape', () => {
    expect(parseSchedstat('123 456 7\n')).toEqual({ cpuNs: 123, runqNs: 456 });
    for (const bad of ['0 0 0', '1 2', '1 2 3 4', '1 -2 3', '1 x 3', '1.5 2 3', '', '99999999999999999999 1 1']) {
      expect(() => parseSchedstat(bad)).toThrow(/not "<cpu ns> <run-queue ns> <slices>"/);
    }
  });

  it('refuses a missing schedstat file loudly, never falling back to wall-clock time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stall-kit-'));
    try {
      expect(() => readThreadSchedstat(join(dir, 'absent'))).toThrow(/cannot read .*never falls back to wall-clock time/);
      writeFileSync(join(dir, 'off'), '0 0 0\n');
      expect(() => readThreadSchedstat(join(dir, 'off'))).toThrow(/reads "0 0 0"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  if (!STALL_MEASURABLE) console.info(STALL_SKIP_REASON);
  (STALL_MEASURABLE ? it : it.skip)('reads this thread’s live schedstat (on a kernel without it, this and every stall measurement fail loudly)', () => {
    const { cpuNs, runqNs } = readThreadSchedstat();
    expect(cpuNs).toBeGreaterThan(0);
    expect(runqNs).toBeGreaterThanOrEqual(0);
  });
});
