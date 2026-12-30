/**
 * CCC collab integration — NOT upstream Docmost code.
 *
 * How much of a span of main-thread time was the span's own work, as a bound: `lo ≤ work ≤ hi`, in ms. A garbage
 * collection pause that lands inside the span runs on the same thread and is no part of what the span did, and a span
 * the scheduler preempts measures that wait on the wall clock but not in thread CPU. The live-cost backstop
 * (update-guard.ts `liveApplied`) compares two such spans, so it must neither blame a span for a pause nor lose a
 * real overrun to one.
 *
 * Per window: start an OUTER v8 GC profiler, read thread CPU and the wall clock, start an INNER profiler; at close the
 * reverse. Every pause inside the CPU window is inside OUTER, and every pause INNER saw is inside the CPU window, so
 * OUTER ≥ the pauses counted in CPU ≥ INNER. A profiler's cost is a pause's wall time, of which at most the window's
 * wait (wall − CPU) was not CPU. Hence `lo = cpu − outer` and `hi = cpu − max(0, inner − wait)`. With no pause and no
 * wait, `lo = hi = cpu`. Profiler bookkeeping (heap statistics around each pause) is a few µs per pause. The bounds
 * are exact to the CPU clock's resolution (thread CPU moves in scheduler ticks, 1-4 ms), which the slack absorbs.
 *
 * One window is open per clock (the default clock is process-wide): opening one stops a leftover's profilers, whose
 * close then reports `lo = hi = cpu`, as does any profiler failure. A window with no clock at all, or one that fails to
 * close, reports UNBOUNDED_WORK, which blames no one (as live's: always re-verified; as the shadow's: any live work
 * over the slack is). Never throws. Without `process.threadCpuUsage` the CPU clock is `performance.now()`; without
 * `v8.GCProfiler` every pause is 0 (both: a plain wall measure).
 */
import * as v8 from 'v8';

/** What a window's work was, at least and at most, in ms. */
export interface WorkBounds {
  lo: number;
  hi: number;
}
export interface WorkWindow {
  close(): WorkBounds;
}
/** Work no clock bounded: at least nothing, at most anything. */
export const UNBOUNDED_WORK: Readonly<WorkBounds> = Object.freeze({ lo: 0, hi: Infinity });
/** Opens a window; the guard's `workClock` option. */
export type WorkClock = () => WorkWindow;

/** A GC pause meter: `stop` returns the ms of pause it saw since `start`. */
export interface GcMeter {
  start(): void;
  stop(): number;
}
export interface WorkSources {
  /** Thread CPU, in ms. */
  cpu: () => number;
  /** Wall clock, in ms. */
  wall: () => number;
  /** A new pause meter, or null when there is none. */
  gcMeter: (() => GcMeter) | null;
}

/** The bounds from one window's CPU and wall spans and its two profilers' pause totals (all ms). */
export function workBounds(cpu: number, wall: number, outerGc: number, innerGc: number): WorkBounds {
  const c = Math.max(0, cpu);
  const wait = Math.max(0, wall - c);
  const lo = Math.max(0, c - Math.max(0, outerGc));
  return { lo, hi: Math.max(lo, c - Math.max(0, innerGc - wait)) };
}

export function createWorkClock(sources: WorkSources): WorkClock {
  /** The open window's profilers (the one slot). */
  let slot: { meters: GcMeter[] } | null = null;
  const stopAll = (meters: GcMeter[]): number[] | null => {
    let ok = true;
    const costs = meters.map((m) => {
      try {
        const ms = m.stop();
        if (!Number.isFinite(ms)) ok = false;
        return ms;
      } catch {
        ok = false;
        return 0;
      }
    });
    return ok ? costs : null;
  };
  const started = (): GcMeter | null => {
    try {
      const meter = sources.gcMeter?.() ?? null;
      meter?.start();
      return meter;
    } catch {
      return null;
    }
  };
  const read = (clock: () => number): number => {
    try {
      const ms = clock();
      return Number.isFinite(ms) ? ms : NaN;
    } catch {
      return NaN;
    }
  };
  return () => {
    if (slot !== null) stopAll(slot.meters);
    const outer = started();
    // Wall outside CPU at both edges, so the wall span holds the CPU span and the wait is never under-read.
    const wall0 = read(sources.wall);
    const cpu0 = read(sources.cpu);
    const inner = outer === null ? null : started();
    const mine = { meters: [outer, inner].filter((m): m is GcMeter => m !== null) };
    slot = mine;
    return {
      close(): WorkBounds {
        try {
          const evicted = slot !== mine;
          const innerGc = !evicted && inner !== null ? stopAll([inner]) : null;
          const cpu1 = read(sources.cpu);
          const wall1 = read(sources.wall);
          const outerGc = !evicted && outer !== null ? stopAll([outer]) : null;
          if (!evicted) slot = null;
          const wall = wall1 - wall0;
          const cpu = Number.isFinite(cpu0) && Number.isFinite(cpu1) ? cpu1 - cpu0 : wall;
          if (!Number.isFinite(cpu)) return UNBOUNDED_WORK;
          if (innerGc === null || outerGc === null || !Number.isFinite(wall)) return workBounds(cpu, cpu, 0, 0);
          return workBounds(cpu, wall, outerGc[0], innerGc[0]);
        } catch {
          return UNBOUNDED_WORK;
        }
      },
    };
  };
}

const threadCpu = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage.bind(process) : null;
const v8GcMeter =
  typeof (v8 as { GCProfiler?: unknown }).GCProfiler === 'function'
    ? (): GcMeter => {
        const profiler = new v8.GCProfiler();
        return {
          start: () => profiler.start(),
          stop: () => (profiler.stop()?.statistics ?? []).reduce((ms, entry) => ms + entry.cost / 1000, 0),
        };
      }
    : null;

/** This runtime's sources: thread CPU and v8's GC profiler, each where it has them. */
export const realWorkSources: WorkSources = {
  cpu: threadCpu
    ? () => {
        const u = threadCpu();
        return (u.user + u.system) / 1000;
      }
    : () => performance.now(),
  wall: () => performance.now(),
  gcMeter: v8GcMeter,
};

/** The process's work clock. */
export const openWorkWindow: WorkClock = createWorkClock(realWorkSources);
