import * as v8 from 'v8';
import { liveCostVerdict } from './update-guard';
import * as vm from 'vm';
import { UNBOUNDED_WORK, createWorkClock, gcPauses, openWorkWindow, realWorkSources, workBounds, type GcMeter, type WorkBounds, type WorkSources } from './work-clock';

/**
 * The work clock's bounds (`lo ≤ work ≤ hi`) and the live-cost verdict on them. A simulated thread runs one window's
 * protocol step by step, and a GC pause (CPU `g` plus `p` preempted inside it, reported as its wall time `g + p`) or a
 * wait (wall only) lands in any gap between the steps or inside the work; then the real profiler, on real pauses. A major
 * pause may also carry a `tail`: main-thread GC CPU the profiler does not report (#1662).
 */

/** The window's protocol, in order: a pause or wait at gap `k` lands just before step `k` (10: after the last). */
const STEPS = ['outer.start', 'wall0', 'cpu0', 'inner.start', 'work', 'inner.stop', 'cpu1', 'wall1', 'outer.stop'] as const;
const GAPS = STEPS.length + 1;
type Pause = { gap: number; g: number; p: number; tail?: number; major?: boolean };
type Wait = { gap: number; ms: number };
type Scenario = { work: number; pauses: readonly Pause[]; waits: readonly Wait[] };

/** One window on the simulated thread; the bounds it reports. */
function simulate({ work, pauses, waits }: Scenario): WorkBounds {
  let cpu = 1_000;
  let wall = 5_000;
  let step = 0;
  const running = new Set<{ total: number; major: boolean }>();
  /** Everything that lands in gaps up to and including `gap`, once. */
  let landed = 0;
  const land = (gap: number) => {
    for (; landed <= gap; landed++) {
      for (const pause of pauses.filter((x) => x.gap === landed)) {
        cpu += pause.g + (pause.tail ?? 0);
        wall += pause.g + pause.p + (pause.tail ?? 0);
        for (const meter of running) {
          meter.total += pause.g + pause.p; // the tail is never reported
          meter.major ||= pause.major === true;
        }
      }
      for (const wait of waits.filter((x) => x.gap === landed)) wall += wait.ms;
    }
  };
  const at = (name: (typeof STEPS)[number]) => {
    expect(STEPS[step]).toBe(name); // the clock runs the protocol in this order
    land(step++);
  };
  const meters: string[] = [];
  const sources: WorkSources = {
    cpu: () => (at(step === STEPS.indexOf('cpu0') ? 'cpu0' : 'cpu1'), cpu),
    wall: () => (at(step === STEPS.indexOf('wall0') ? 'wall0' : 'wall1'), wall),
    gcMeter: () => {
      const which = meters.length === 0 ? 'outer' : 'inner';
      meters.push(which);
      const meter = { total: 0, major: false };
      return {
        start: () => (at(`${which}.start`), running.add(meter)),
        stop: () => (at(`${which}.stop`), running.delete(meter), { ms: meter.total, major: meter.major }),
      };
    },
  };
  const window = createWorkClock(sources)();
  at('work');
  cpu += work;
  wall += work;
  const bounds = window.close();
  land(GAPS - 1);
  expect(step).toBe(STEPS.length);
  return bounds;
}

/** Young pauses, every size; then major ones, whose main-thread work the profiler partly misses (`tail`). */
const PAUSES: Omit<Pause, 'gap'>[] = [
  ...[0.5, 30, 300].flatMap((g) => [0, 20, 200].map((p) => ({ g, p }))),
  ...[
    { g: 0.5, p: 0, tail: 300 },
    { g: 300, p: 0, tail: 200 },
    { g: 30, p: 200, tail: 500 },
  ].map((x) => ({ ...x, major: true })),
];
/** No pause and no wait, one pause in each gap of each size, one wait in each gap, and each pause beside each wait. */
function scenarios(work: number): Scenario[] {
  const pauses: Pause[][] = [[], ...Array.from({ length: GAPS }, (_, gap) => PAUSES.map((x) => [{ gap, ...x }])).flat()];
  const waits: Wait[][] = [[], ...Array.from({ length: GAPS }, (_, gap) => [5, 400].map((ms) => [{ gap, ms }])).flat()];
  return pauses.flatMap((ps) => waits.map((ws) => ({ work, pauses: ps, waits: ws })));
}
/** Two pauses, in every pair of gaps. */
function pairs(work: number): Scenario[] {
  const out: Scenario[] = [];
  for (let a = 0; a < GAPS; a++) for (let b = a; b < GAPS; b++) out.push({ work, pauses: [{ gap: a, g: 30, p: 200 }, { gap: b, g: 300, p: 0 }], waits: [{ gap: (a + b) % GAPS, ms: 5 }] });
  return out;
}
const EPS = 1e-9;

describe('work bounds on a simulated thread', () => {
  it('every pause and wait placement: lo <= work <= hi', () => {
    let checked = 0;
    for (const work of [0, 1, 20, 100]) {
      for (const scenario of [...scenarios(work), ...pairs(work)]) {
        const { lo, hi } = simulate(scenario);
        expect({ scenario, ok: lo <= work + EPS && work <= hi + EPS && lo <= hi }).toEqual({ scenario, ok: true });
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5_000); // anti-vacuity: the grid ran
  });

  it('the bounds are tight with no pause and no wait: lo = hi = work', () => {
    for (const work of [0, 1, 20, 100]) expect(simulate({ work, pauses: [], waits: [] })).toEqual({ lo: work, hi: work });
  });

  it('a pause inside the CPU window that only the outer profiler saw (at a read edge) moves lo only', () => {
    // between the first CPU read and the inner start, and between the inner stop and the last CPU read
    for (const gap of [STEPS.indexOf('inner.start'), STEPS.indexOf('cpu1')]) {
      expect(simulate({ work: 20, pauses: [{ gap, g: 300, p: 0 }], waits: [] })).toEqual({ lo: 20, hi: 320 });
    }
    // seen by both (inside the work): exact
    expect(simulate({ work: 20, pauses: [{ gap: STEPS.indexOf('work'), g: 300, p: 0 }], waits: [] })).toEqual({ lo: 20, hi: 20 });
    // before the first CPU read: in no CPU window, so lo is clamped at 0 under the work and hi stays the work
    expect(simulate({ work: 20, pauses: [{ gap: STEPS.indexOf('cpu0'), g: 300, p: 0 }], waits: [] })).toEqual({ lo: 0, hi: 20 });
  });

  it('a preempted pause is netted only up to the wait the window measured', () => {
    // a 300 ms pause, 200 ms of it preempted: the profiler reports 500
    expect(simulate({ work: 20, pauses: [{ gap: STEPS.indexOf('work'), g: 300, p: 200 }], waits: [] })).toEqual({ lo: 0, hi: 20 });
  });

  it('a major GC the outer profiler saw leaves no lower bound: its unreported main-thread work is no one\'s (#1662)', () => {
    const work = STEPS.indexOf('work');
    // 40 ms of pause reported, 250 ms more of its main-thread work not: lo is 0, hi still holds the work
    expect(simulate({ work: 20, pauses: [{ gap: work, g: 40, p: 0, tail: 250, major: true }], waits: [] })).toEqual({ lo: 0, hi: 270 });
    // with no tail too, and wherever the outer profiler saw it
    expect(simulate({ work: 20, pauses: [{ gap: work, g: 40, p: 0, major: true }], waits: [] })).toEqual({ lo: 0, hi: 20 });
    expect(simulate({ work: 20, pauses: [{ gap: STEPS.indexOf('cpu0'), g: 40, p: 0, major: true }], waits: [] })).toEqual({ lo: 0, hi: 20 });
  });
});

describe('the live-cost verdict on work bounds', () => {
  const BOUND = (shadow: number) => 4 * shadow + 50;
  /** Shadow windows: each work, a sample of placements (every 37th scenario). */
  const shadows = (work: number) => scenarios(work).filter((_, i) => i % 37 === 0);

  it('P1: an honest frame (live work within the bound) is never blamed, for any pause or wait placement on either side', () => {
    let checked = 0;
    for (const shadowWork of [1, 20]) {
      const shadowBounds = shadows(shadowWork).map(simulate);
      for (const liveWork of [0, shadowWork, BOUND(shadowWork)]) {
        for (const scenario of [...scenarios(liveWork), ...pairs(liveWork)]) {
          const live = simulate(scenario);
          for (const shadow of shadowBounds) {
            if (liveCostVerdict(live, shadow) === 'blame') throw new Error(`blamed: ${JSON.stringify({ scenario, live, shadow })}`);
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(100_000);
  });

  it('P2: a frame whose live work passes the bound is always at least re-verified', () => {
    let checked = 0;
    for (const shadowWork of [1, 20]) {
      const shadowBounds = shadows(shadowWork).map(simulate);
      for (const liveWork of [BOUND(shadowWork) + 0.001, BOUND(shadowWork) + 1, 10 * BOUND(shadowWork)]) {
        for (const scenario of [...scenarios(liveWork), ...pairs(liveWork)]) {
          const live = simulate(scenario);
          for (const shadow of shadowBounds) {
            if (liveCostVerdict(live, shadow) === 'none') throw new Error(`missed: ${JSON.stringify({ scenario, live, shadow })}`);
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(100_000);
  });

  it('P3: with no pause and no wait the verdict is the raw rule (blame past 4x + 50 ms, else nothing)', () => {
    for (const shadowWork of [0, 1, 10, 20, 100]) {
      for (const liveWork of [0, 30, BOUND(shadowWork) - 1, BOUND(shadowWork), BOUND(shadowWork) + 0.5, 1_000]) {
        const verdict = liveCostVerdict(simulate({ work: liveWork, pauses: [], waits: [] }), simulate({ work: shadowWork, pauses: [], waits: [] }));
        expect({ shadowWork, liveWork, verdict }).toEqual({ shadowWork, liveWork, verdict: liveWork > BOUND(shadowWork) ? 'blame' : 'none' });
      }
    }
  });
});

describe('workBounds', () => {
  it('lo = cpu - outer, hi = cpu - max(0, inner - wait), clamped: 0 <= lo <= hi', () => {
    expect(workBounds(100, 100, 30, 30)).toEqual({ lo: 70, hi: 70 });
    expect(workBounds(100, 150, 30, 30)).toEqual({ lo: 70, hi: 100 }); // the pause may have been the wait
    expect(workBounds(100, 120, 30, 30)).toEqual({ lo: 70, hi: 90 });
    expect(workBounds(10, 10, 500, 500)).toEqual({ lo: 0, hi: 0 });
    expect(workBounds(-3, 0, 0, 0)).toEqual({ lo: 0, hi: 0 }); // a clock that stepped back
    expect(workBounds(100, 100, 10, 40)).toEqual({ lo: 90, hi: 90 }); // inner > outer (bookkeeping): hi never under lo
    expect(workBounds(100, 100, 30, 30, true)).toEqual({ lo: 0, hi: 70 }); // a major GC: no lower bound
  });
});

describe('gcPauses: the v8 meter\'s reading of its profiler\'s rows (#1662)', () => {
  const row = (gcType: string, cost: number) => ({ gcType, cost }); // cost in µs
  it('young collections are not major; a major or an unknown event type is; ms sums every row', () => {
    expect(gcPauses([])).toEqual({ ms: 0, major: false });
    expect(gcPauses([row('Scavenge', 1_500), row('MinorMarkSweep', 500)])).toEqual({ ms: 2, major: false });
    for (const gcType of ['MarkSweepCompact', 'IncrementalMarking', 'ProcessWeakCallbacks', 'SomeFutureType', '']) {
      expect({ gcType, ...gcPauses([row('Scavenge', 1_000), row(gcType, 3_000)]) }).toEqual({ gcType, ms: 4, major: true });
    }
  });
});

describe('the work clock degrades, never throws', () => {
  /** A scripted thread: each CPU read and each wall read advances its clock by 10 ms (no wait); each profiler saw `pause`. */
  function scripted(over: Partial<WorkSources> = {}, pause = 0): { sources: WorkSources; log: string[] } {
    let cpu = 0;
    let wall = 0;
    const log: string[] = [];
    const meter = (name: string): GcMeter => ({ start: () => log.push(`${name} start`), stop: () => (log.push(`${name} stop`), { ms: pause, major: false }) });
    let n = 0;
    return {
      log,
      sources: {
        cpu: () => (cpu += 10),
        wall: () => (wall += 10),
        gcMeter: () => meter(n++ % 2 === 0 ? 'outer' : 'inner'),
        ...over,
      },
    };
  }

  it('no GC profiler: lo = hi = CPU', () => {
    const { sources } = scripted({ gcMeter: null });
    expect(createWorkClock(sources)().close()).toEqual({ lo: 10, hi: 10 });
  });

  it('a profiler that throws at start or stop, or reports nonsense: lo = hi = CPU', () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    for (const meter of [
      { start: boom, stop: () => ({ ms: 5, major: false }) },
      { start: () => undefined, stop: boom },
      { start: () => undefined, stop: () => ({ ms: NaN, major: false }) },
      { start: () => undefined, stop: () => ({ ms: 5 }) as never }, // no major flag
      { start: () => undefined, stop: () => ({ ms: 5, major: 'yes' }) as never },
    ]) {
      expect(createWorkClock(scripted({ gcMeter: () => meter }).sources)().close()).toEqual({ lo: 10, hi: 10 });
    }
    expect(createWorkClock(scripted({ gcMeter: boom }).sources)().close()).toEqual({ lo: 10, hi: 10 });
  });

  it('a CPU clock that throws: the wall span', () => {
    let wall = 0;
    const clock = createWorkClock({ cpu: () => { throw new Error('boom'); }, wall: () => (wall += 7), gcMeter: null });
    expect(clock().close()).toEqual({ lo: 7, hi: 7 });
  });

  it('a wall clock that throws: lo = hi = CPU; no clock at all: never blamed, always re-verified', () => {
    const boom = (): never => {
      throw new Error('boom');
    };
    expect(createWorkClock(scripted({ wall: boom }, 4).sources)().close()).toEqual({ lo: 10, hi: 10 }); // nothing netted
    let n = 0;
    const late = (): number => {
      if (n++ > 0) throw new Error('boom'); // reads at the open, throws at the close
      return 0;
    };
    for (const sources of [scripted({ cpu: boom, wall: boom }).sources, scripted({ cpu: late, wall: boom }).sources]) {
      n = 0;
      const bounds = createWorkClock(sources)().close();
      expect(bounds).toEqual(UNBOUNDED_WORK);
      expect(liveCostVerdict(bounds, { lo: 10, hi: 10 })).toBe('reverify'); // as live: re-verified, never blamed
      expect(liveCostVerdict({ lo: 60, hi: 60 }, bounds)).toBe('reverify'); // as the shadow: likewise
    }
  });

  it('one window at a time: a new window stops a leftover\'s profilers, whose close then reports lo = hi = CPU', () => {
    const { sources, log } = scripted({}, 4);
    const clock = createWorkClock(sources);
    const left = clock(); // never closed in time (a throw skipped its close)
    const next = clock();
    expect(log).toEqual(['outer start', 'inner start', 'outer stop', 'inner stop', 'outer start', 'inner start']);
    expect(next.close()).toEqual({ lo: 6, hi: 6 }); // CPU 10, both profilers saw 4
    const { lo, hi } = left.close();
    expect(lo).toBeGreaterThan(0);
    expect(lo).toBe(hi); // no GC netted
    expect(log.filter((l) => l.endsWith('stop'))).toHaveLength(4); // nothing stopped twice
  });
});

describe('this runtime', () => {
  it('has thread CPU time and the v8 GC profiler (the work clock\'s sources)', () => {
    expect(typeof process.threadCpuUsage).toBe('function');
    expect(typeof v8.GCProfiler).toBe('function');
    expect(realWorkSources.gcMeter).not.toBeNull();
  });

  it('natural GC pauses: inner <= outer, outer within the wall span, lo <= hi, and at least one pause seen', () => {
    const totals: number[] = [];
    const gcMeter = realWorkSources.gcMeter!;
    const clock = createWorkClock({
      ...realWorkSources,
      gcMeter: () => {
        const meter = gcMeter();
        return {
          start: meter.start,
          stop: () => {
            const seen = meter.stop();
            totals.unshift(seen.ms);
            return seen;
          },
        };
      },
    });
    let seen = 0;
    for (let round = 0; round < 20 && seen < 3; round++) {
      const wall0 = performance.now();
      const window = clock();
      let keep: unknown[] = [];
      for (let i = 0; i < 300_000; i++) keep.push({ i, s: `x${i}` }); // young-generation pressure: scavenges
      keep = [];
      const { lo, hi } = window.close();
      const wall = performance.now() - wall0;
      const [outer, inner] = totals.splice(0, 2); // unshifted: outer (stopped last) first
      const slack = 0.5; // the profilers' bookkeeping around each pause (µs each) and timer reads
      expect({ inner, outer, wall, lo, hi, ok: inner <= outer + slack && outer <= wall + slack && lo <= hi }).toEqual(expect.objectContaining({ ok: true }));
      if (outer > 0) seen++;
      expect(keep).toHaveLength(0);
    }
    expect(seen).toBeGreaterThan(0);
  });

  it('a full GC inside a window is reported major, and leaves no lower bound (#1662)', () => {
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const stops: { ms: number; major: boolean }[] = [];
    const gcMeter = realWorkSources.gcMeter!;
    const clock = createWorkClock({
      ...realWorkSources,
      gcMeter: () => {
        const meter = gcMeter();
        return { start: meter.start, stop: () => (stops.push(meter.stop()), stops[stops.length - 1]) };
      },
    });
    const window = clock();
    gc();
    const { lo, hi } = window.close();
    expect(stops).toHaveLength(2); // the inner and the outer profiler both saw it
    for (const seen of stops) expect({ major: seen.major, paused: seen.ms > 0 }).toEqual({ major: true, paused: true });
    expect(lo).toBe(0);
    expect(hi).toBeGreaterThanOrEqual(0);
  });

  it('a window with young GCs only reports pauses that are not major, so they keep a lower bound', () => {
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc') as () => void;
    gc(); // no major cycle in flight, and nothing the loop allocates survives to grow the old generation
    const meter = realWorkSources.gcMeter!();
    meter.start();
    let sink: unknown = null;
    for (let i = 0; i < 2_000_000; i++) sink = { i, s: `x${i}` }; // short-lived garbage: scavenges only
    const seen = meter.stop();
    expect(sink).not.toBeNull();
    expect({ paused: seen.ms > 0, major: seen.major }).toEqual({ paused: true, major: false }); // anti-vacuity: a GC ran
  });

  it('the process clock answers a plain window: 0 <= lo <= hi', () => {
    const { lo, hi } = openWorkWindow().close();
    expect(lo).toBeGreaterThanOrEqual(0);
    expect(hi).toBeGreaterThanOrEqual(lo);
  });
});
