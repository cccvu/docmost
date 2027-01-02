/**
 * wiki-v2 #1743: the stall kit nets garbage-collection pauses out of a gap as the collab live-cost check does
 * (work-clock.ts `workBounds`): per gap, at most and at least how much of the stall was the gap's own work, and a budget
 * verdict that re-measures while those two straddle the budget. Scripted cases pin the arithmetic; live ones pin that a
 * real hold fails and that a gap of only a GC pause passes.
 */
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import type { GcMeter, GcPauses } from '../../authz/collab-ingress/work-clock';
import { realWorkSources } from '../../authz/collab-ingress/work-clock';
import {
  describeGap,
  readThreadSchedstat,
  STALL_MEASURABLE,
  STALL_SKIP_REASON,
  stallBudgetVerdict,
  startStallMonitor,
  withinStallBudget,
  type LoopGap,
  type StallProbe,
  type StallReport,
} from './main-thread-stall.testkit';

jest.setTimeout(120_000);

type Read = { ms: number } | { runqMs: number; cpuMs?: number };

/** Scripted readings in call order: each sample reads the clock, the counters, the clock. */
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

/** A meter that reports the scripted pauses, one per gap, and refuses a stop without a start. */
function scriptedMeter(pauses: GcPauses[]): GcMeter & { starts: number } {
  let running = false;
  const m = {
    starts: 0,
    start() {
      if (running) throw new Error('meter started twice');
      running = true;
      m.starts++;
    },
    stop(): GcPauses {
      if (!running) throw new Error('meter stopped without a start');
      running = false;
      const p = pauses.shift();
      if (!p) throw new Error('meter read past its script');
      return p;
    },
  };
  return m;
}

/** One gap of `wallMs` with `runqMs` of run-queue wait and the given GC pauses, measured by `stop()` alone. */
function gapOf(wallMs: number, runqMs: number, gc: GcPauses | null, cpuMs = 0): StallReport {
  const probe = scripted([...pair(0, 0, 0), ...pair(wallMs, runqMs, cpuMs)]);
  return startStallMonitor({ intervalMs: 1e9, keepOverMs: 0, probe, gcMeter: gc ? scriptedMeter([gc]) : null }).stop();
}
const young = (ms: number): GcPauses => ({ ms, major: false });
const major = (ms: number): GcPauses => ({ ms, major: true });
const report = (...gaps: Array<Pick<LoopGap, 'stallMs' | 'workHiMs' | 'workLoMs'>>): StallReport => {
  const full = gaps.map((g, i) => ({ wallMs: g.stallMs, runqMs: 0, cpuMs: 0, gcMs: 0, majorGc: false, endMs: i, ...g }));
  return {
    maxStallMs: Math.max(0, ...full.map((g) => g.stallMs)),
    maxWorkHiMs: Math.max(0, ...full.map((g) => g.workHiMs)),
    maxWorkLoMs: Math.max(0, ...full.map((g) => g.workLoMs)),
    gaps: full,
  };
};

describe('wiki-v2 #1743: per gap, the most and the least of the stall that was the gap’s own work', () => {
  it('a young pause: at most the stall minus the pause’s part outside the run-queue wait, at least the stall minus the whole pause', () => {
    const r = gapOf(400, 90, young(100), 280);
    expect(r.gaps).toEqual([{ wallMs: 400, runqMs: 90, stallMs: 310, cpuMs: 280, gcMs: 100, majorGc: false, workHiMs: 300, workLoMs: 210, endMs: 400 }]);
    expect([r.maxStallMs, r.maxWorkHiMs, r.maxWorkLoMs]).toEqual([310, 300, 210]);
    expect(stallBudgetVerdict(r, 301)).toBe('pass');
    expect(stallBudgetVerdict(r, 250)).toBe('undecided');
    expect(stallBudgetVerdict(r, 210)).toBe('fail');
    expect(stallBudgetVerdict(r, 150)).toBe('fail');
  });

  it('a major pause: no lower bound (its main-thread work is not all reported), the same upper bound', () => {
    const r = gapOf(400, 90, major(100));
    expect([r.gaps[0].majorGc, r.maxWorkHiMs, r.maxWorkLoMs]).toEqual([true, 300, 0]);
    expect(stallBudgetVerdict(r, 150)).toBe('undecided');
  });

  it('run-queue wait that overlaps a pause is never subtracted twice: 200 ms of work, a 100 ms pause spent in the run queue', () => {
    // wall 300 = 200 ms of work + a 100 ms pause the thread spent preempted: stall 200, of which none was the pause
    const r = gapOf(300, 100, young(100));
    expect(r.maxWorkHiMs).toBe(200);
    expect(r.maxWorkLoMs).toBe(100);
    expect(stallBudgetVerdict(r, 150)).not.toBe('pass'); // `stall − gc` would read 100 and pass a 200 ms hold
    expect(stallBudgetVerdict(r, 150)).toBe('undecided');
  });

  it('clamps at 0: a pause longer than the stall, and a run-queue wait longer than the pause', () => {
    expect(gapOf(100, 0, young(150)).gaps[0]).toMatchObject({ stallMs: 100, workHiMs: 0, workLoMs: 0 });
    expect(gapOf(300, 200, major(81)).gaps[0]).toMatchObject({ stallMs: 100, workHiMs: 100, workLoMs: 0 });
  });

  it('with no meter (the scripted probe’s default, or `gcMeter: null`) both bounds are the raw stall', () => {
    const def = startStallMonitor({ intervalMs: 1e9, probe: scripted([...pair(0, 0), ...pair(450, 5)]) }).stop();
    const none = gapOf(450, 5, null);
    for (const r of [def, none]) {
      expect(r.gaps[0]).toMatchObject({ stallMs: 445, gcMs: 0, majorGc: false, workHiMs: 445, workLoMs: 445 });
      expect(stallBudgetVerdict(r, 445)).toBe('fail');
      expect(stallBudgetVerdict(r, 446)).toBe('pass');
    }
  });

  /** Samples `gaps` gaps on fake timers: the interval fires once per gap but the last, which `stop()` takes. */
  function sampled(reads: Read[], meter: GcMeter | null, gaps: number, keepOverMs = 0): StallReport {
    jest.useFakeTimers();
    try {
      const monitor = startStallMonitor({ intervalMs: 10, keepOverMs, probe: scripted(reads), gcMeter: meter });
      for (let i = 1; i < gaps; i++) jest.advanceTimersByTime(10);
      return monitor.stop();
    } finally {
      jest.useRealTimers();
    }
  }

  it('the meter runs per gap: started after each read pair, stopped before the next, never left running', () => {
    const meter = scriptedMeter([young(1), young(2), major(3)]);
    const r = sampled([...pair(0, 0), ...pair(200, 0), ...pair(400, 0), ...pair(600, 0)], meter, 3);
    expect(r.gaps.map((g) => [g.gcMs, g.majorGc])).toEqual([[1, false], [2, false], [3, true]]);
    expect(meter.starts).toBe(3);
    expect(() => meter.stop()).toThrow(/without a start/);
  });

  it('the #1743 CI gaps (a 382 ms gap: 200 ms run-queue wait, 81 ms of GC) are undecided at 150 ms, never a pass', () => {
    for (const kind of [young, major]) {
      const r = sampled([...pair(0, 0), ...pair(158, 90, 61), ...pair(540, 290, 239)], scriptedMeter([kind(54), kind(81)]), 2, 100);
      expect(r.gaps.map((g) => [Math.round(g.stallMs), Math.round(g.workHiMs)])).toEqual([[68, 68], [182, 182]]);
      expect(stallBudgetVerdict(r, 150)).toBe('undecided');
    }
  });

  it('describeGap prints the GC pause, whether it was major, and the work bounds', () => {
    expect(describeGap(gapOf(382, 200, major(81), 178).gaps[0])).toBe(
      '382 ms gap (run-queue wait 200 ms, stall 182 ms: on CPU 178 ms, GC 81 ms major, work 0–182 ms) ending at +382 ms',
    );
    expect(describeGap(gapOf(400, 90, young(100), 280).gaps[0])).toBe(
      '400 ms gap (run-queue wait 90 ms, stall 310 ms: on CPU 280 ms, GC 100 ms young, work 210–300 ms) ending at +400 ms',
    );
  });
});

describe('wiki-v2 #1743: withinStallBudget re-measures an undecided verdict, and fails closed', () => {
  const PASS = report({ stallMs: 120, workHiMs: 100, workLoMs: 90 });
  const UNDECIDED = report({ stallMs: 182, workHiMs: 182, workLoMs: 0 });
  const FAIL = report({ stallMs: 300, workHiMs: 300, workLoMs: 280 });
  async function run(sequence: StallReport[], budget = 150) {
    const logs: string[] = [];
    let calls = 0;
    const verdict = await withinStallBudget(
      async () => {
        const r = sequence[calls++];
        if (!r) throw new Error('measured past the script');
        return r;
      },
      budget,
      3,
      (line) => logs.push(line),
    );
    return { verdict, logs, calls };
  }

  it('a pass is taken at once; a fail at once fails', async () => {
    expect(await run([PASS])).toEqual({ verdict: 'within budget', logs: [], calls: 1 });
    const failed = await run([FAIL]);
    expect([failed.calls, failed.logs]).toEqual([1, []]);
    expect(failed.verdict).toMatch(/^over budget 150 ms on attempt 1 of 3:\nattempt 1 fail: work at most 300 ms, at least 280 ms, raw stall 300 ms/);
  });

  it('undecided then a pass: within budget, one STALL_UNDECIDED line', async () => {
    const r = await run([UNDECIDED, PASS]);
    expect([r.verdict, r.calls]).toEqual(['within budget', 2]);
    expect(r.logs).toEqual([expect.stringMatching(/^STALL_UNDECIDED attempt 1 of 3: budget 150 ms, work at most 182 ms, at least 0 ms, raw stall 182 ms/)]);
  });

  it('undecided on every attempt fails, listing every attempt', async () => {
    const r = await run([UNDECIDED, UNDECIDED, UNDECIDED]);
    expect([r.calls, r.logs.length]).toEqual([3, 3]);
    expect(r.verdict).toMatch(/^over budget 150 ms: undecided on all 3 attempts:/);
    expect(r.verdict.match(/^attempt \d undecided/gm)).toEqual(['attempt 1 undecided', 'attempt 2 undecided', 'attempt 3 undecided']);
  });

  it('refuses an attempts count that is not a positive integer, before measuring', async () => {
    for (const attempts of [0, 1.5]) {
      let calls = 0;
      const measure = () => (calls++, PASS);
      await expect(withinStallBudget(measure, 150, attempts, () => undefined)).rejects.toThrow(`withinStallBudget: attempts must be a positive integer, got ${attempts}`);
      expect(calls).toBe(0);
    }
  });

  it('undecided then a fail stops at the fail, listing both attempts', async () => {
    const r = await run([UNDECIDED, FAIL, PASS]);
    expect([r.calls, r.logs.length]).toEqual([2, 1]);
    expect(r.verdict).toMatch(/^over budget 150 ms on attempt 2 of 3:\nattempt 1 undecided.*\n(?:.*\n)*attempt 2 fail/);
  });
});

// ───────────────────────────── live: the real clock, schedstat and v8 GC profiler ─────────────────────────────

if (!STALL_MEASURABLE) console.info(STALL_SKIP_REASON);
const live = STALL_MEASURABLE ? describe : describe.skip;

/** (b1)'s heap, at module scope so it stays live across the forced collections. */
const ballast: { heap: unknown[] | null } = { heap: null };
// about 160 MiB live, well inside a CI jest worker's 1 GiB idle limit (`--workerIdleMemoryLimit=1G`); a full GC of it
// still pauses well over (b1)'s 30 ms floor
const BALLAST_OBJECTS = 2_000_000;

live('wiki-v2 #1743: on the live probe and GC meter', () => {
  let gc!: () => void;
  beforeAll(() => {
    v8.setFlagsFromString('--expose_gc');
    gc = vm.runInNewContext('gc') as () => void;
  });
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** A monitor around one synchronous block (the block's gap is the one it ends). */
  async function around(block: () => void, intervalMs = 10): Promise<StallReport> {
    const monitor = startStallMonitor({ intervalMs, keepOverMs: 0 });
    try {
      await tick(20);
      block();
      await tick(20);
    } catch (err) {
      monitor.stop();
      throw err;
    }
    return monitor.stop();
  }
  /** Spends `ms` of this thread's CPU time (counted on CPU time, so a shared core cannot shorten it). */
  function burn(ms: number, step: () => void = () => undefined): void {
    const start = readThreadSchedstat().cpuNs;
    const giveUpAt = performance.now() + 15_000;
    while (readThreadSchedstat().cpuNs - start < ms * 1e6) {
      for (let i = 0; i < 200; i++) step();
      if (performance.now() > giveUpAt) throw new Error(`this thread's CPU time did not reach ${ms} ms within 15 s`);
    }
  }
  const worst = (r: StallReport): LoopGap => r.gaps.reduce((a, b) => (b.workHiMs > a.workHiMs ? b : a));
  /** A full GC first, so the block meets no major cycle already in flight. */
  const clean = (block: () => void) => () => {
    gc();
    return around(block);
  };

  it('(a) a 300 ms CPU hold after a full GC fails at 150 and 250 ms on its first attempt, with no major GC in its gap', async () => {
    const r = await clean(() => burn(300))();
    expect(worst(r).majorGc).toBe(false);
    expect([stallBudgetVerdict(r, 150), stallBudgetVerdict(r, 250)]).toEqual(['fail', 'fail']);
  });

  it('(a′) the same with a 1 ms sampler', async () => {
    gc();
    const r = await around(() => burn(300), 1);
    expect(worst(r).majorGc).toBe(false);
    expect([stallBudgetVerdict(r, 150), stallBudgetVerdict(r, 250)]).toEqual(['fail', 'fail']);
  });

  it('(a″) a 400 ms hold that allocates (young GCs inside it) still fails at 250 ms', async () => {
    const ring: Array<{ i: number; s: string }> = new Array(1024);
    let i = 0;
    const r = await clean(() =>
      burn(400, () => {
        ring[i & 1023] = { i, s: `x${i}` };
        i++;
      }),
    )();
    const g = worst(r);
    expect(g.gcMs).toBeGreaterThan(0); // young pauses did land in it: the case is not vacuous
    expect(g.majorGc).toBe(false);
    expect(stallBudgetVerdict(r, 250)).toBe('fail');
  });

  it('(b1) a gap that is only a major GC passes a budget of half its pause (the raw stall fails it)', async () => {
    // a heap that takes tens of ms to mark, held where V8 cannot see it die (a local read no more would be collected)
    const keep: Array<{ i: number; n: unknown; s: string }> = (ballast.heap = []);
    for (let k = 0; k < BALLAST_OBJECTS; k++) keep.push({ i: k, n: k ? keep[k - 1] : null, s: `x${k % 1000}` });
    try {
      const gcOnly = () => around(() => gc(), 2); // a short interval: an idle gap's sleep counts as stall too
      // the budget on the same clock as the raw figures it must fail: a reference GC's own raw stall, run-queue wait out
      const reference = (await gcOnly()).maxStallMs;
      expect(reference).toBeGreaterThan(30); // a budget of half of it is still a real budget
      const budget = reference / 2;
      const raws: number[] = [];
      const verdict = await withinStallBudget(async () => {
        const r = await gcOnly();
        raws.push(r.maxStallMs);
        return r;
      }, budget);
      expect(Math.max(...raws)).toBeGreaterThanOrEqual(budget); // on the raw stall it fails
      expect(verdict).toBe('within budget');
      expect(ballast.heap?.length).toBe(BALLAST_OBJECTS);
    } finally {
      ballast.heap = null;
      gc();
    }
  });

  it('(b2) a full GC and a 300 ms hold in the same gap, every attempt: undecided three times, so it fails', async () => {
    const logs: string[] = [];
    const verdict = await withinStallBudget(() => around(() => (gc(), burn(300))), 250, 3, (l) => logs.push(l));
    expect(logs).toHaveLength(3);
    expect(verdict).toMatch(/^over budget 250 ms: undecided on all 3 attempts:/);
  });

  it('(b3) undecided (a hold beside a full GC), then a clean hold: fails on attempt 2', async () => {
    const logs: string[] = [];
    let attempt = 0;
    const verdict = await withinStallBudget(
      () => (++attempt === 1 ? around(() => (gc(), burn(300))) : clean(() => burn(300))()),
      250,
      3,
      (l) => logs.push(l),
    );
    expect([attempt, logs.length]).toEqual([2, 1]);
    expect(verdict).toMatch(/^over budget 250 ms on attempt 2 of 3:/);
  });

  it('the meter’s cost: a start/stop pair is microseconds, and a 1 ms sampler with it costs about the same CPU as without', async () => {
    const meter = realWorkSources.gcMeter!();
    const N = 10_000;
    const t0 = performance.now();
    for (let k = 0; k < N; k++) {
      meter.start();
      meter.stop();
    }
    const perPairUs = ((performance.now() - t0) * 1000) / N;
    const cpuOf = async (gcMeter: GcMeter | null | undefined) => {
      const before = readThreadSchedstat().cpuNs;
      const monitor = startStallMonitor({ intervalMs: 1, ...(gcMeter === undefined ? {} : { gcMeter }) });
      await tick(300);
      monitor.stop();
      return (readThreadSchedstat().cpuNs - before) / 1e6;
    };
    const best = async (gcMeter: GcMeter | null | undefined) => Math.min(await cpuOf(gcMeter), await cpuOf(gcMeter), await cpuOf(gcMeter));
    const without = await best(null);
    const withMeter = await best(undefined);
    process.stdout.write(`stall kit GC meter: ${perPairUs.toFixed(2)} µs per start/stop; 300 ms of a 1 ms sampler: ${withMeter.toFixed(1)} ms CPU with the meter, ${without.toFixed(1)} ms without\n`);
    expect(perPairUs).toBeLessThan(50);
    expect(withMeter).toBeLessThan(without * 1.5 + 10);
  });
});
