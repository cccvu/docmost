/**
 * wiki-v2 issue 1032 — the converter CHILD PROCESS entry. Fork-owned.
 *
 * The engine (content-parse.service.ts) starts this file as `bash -c 'ulimit -d <cap KiB>; exec node
 * --max-old-space-size=<memoryMb> --stack-size=<KiB> content-parse.child.js'` with an IPC channel ('advanced'
 * serialization), so every conversion of untrusted content runs in a process of its own, inside a kernel-enforced
 * data cap (RLIMIT_DATA: since Linux 4.7 every private writable mapping — the V8 heap, malloc arenas, ArrayBuffers,
 * thread stacks — so native memory is bounded too, at allocation time). A V8 heap-limit exit, a refused allocation
 * that aborts, or the deadline's SIGKILL ends this process only; the engine answers the request and promotes its hot
 * spare.
 *
 * On start it:
 *   - offers itself to the kernel killing it under memory pressure first (`oom_score_adj` 1000, best effort, Linux
 *     only), so under cgroup pressure the kernel kills a converter, never the engine;
 *   - lowers its own CPU priority to nice CONVERTER_NICE (best effort, Linux only; wiki-v2 #1119), every thread it has
 *     at that point, so the engine's main thread wins a CPU it shares with a conversion; threads started later inherit
 *     it. The result rides on the ready message, and the engine logs CONVERTER_NICE_UNSET when it did not hold;
 *   - exits when the engine goes away (IPC `disconnect`), so it never outlives it;
 *   - runs the boot canary (Linux only): `/proc/self/limits` must show `Max data size` equal to the configured cap,
 *     and allocating that cap must fail. The result rides on the ready message; the engine refuses import-class work
 *     while a child's canary failed (CONVERTER_RLIMIT_MISSING), and keeps serving edits.
 * Then it answers one request at a time through the op table (content-parse.ops.ts), with a `setImmediate` between
 * jobs so a parse window's asynchronous close() finishes before the next job starts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import { childOps, dispatch } from './content-parse.ops';
import type { ChildMessage, NiceReport, ParseRequest, RlimitCanary } from './content-parse.worker';
import { CONVERTER_DATA_CAP_ENV } from './converter-protocol';

/** `Max data size`'s soft limit from /proc/self/limits: a byte count, `unlimited`, or null when absent. */
export function parseDataLimit(limits: string): number | 'unlimited' | null {
  const m = /^Max data size\s+(\S+)\s+(\S+)\s+bytes\s*$/m.exec(limits);
  if (!m) return null;
  if (m[1] === 'unlimited') return 'unlimited';
  return /^\d+$/.test(m[1]) ? Number(m[1]) : null;
}

export interface CanaryProbe {
  platform: NodeJS.Platform;
  /** /proc/self/limits. */
  readLimits: () => string;
  /** Allocate `bytes` (an ArrayBuffer): must throw under the cap. */
  allocate: (bytes: number) => unknown;
}

const realProbe: CanaryProbe = {
  platform: process.platform,
  readLimits: () => fs.readFileSync('/proc/self/limits', 'utf8'),
  allocate: (bytes) => new ArrayBuffer(bytes),
};

/** The boot canary: is the kernel data cap in force at `capBytes`? Not checked off Linux. Never throws. */
export function rlimitCanary(capBytes: number, probe: CanaryProbe = realProbe): RlimitCanary {
  if (probe.platform !== 'linux') return { checked: false, ok: true, reason: `platform=${probe.platform}` };
  if (!Number.isSafeInteger(capBytes) || capBytes <= 0) return { checked: true, ok: false, reason: 'no configured cap' };
  let limit: number | 'unlimited' | null;
  try {
    limit = parseDataLimit(probe.readLimits());
  } catch (err) {
    return { checked: true, ok: false, reason: `limits unreadable: ${(err as Error).message}` };
  }
  if (limit !== capBytes) return { checked: true, ok: false, reason: `Max data size=${limit} expected=${capBytes}` };
  try {
    probe.allocate(capBytes);
  } catch {
    return { checked: true, ok: true };
  }
  return { checked: true, ok: false, reason: `an allocation of the whole cap (${capBytes} bytes) succeeded` };
}

/**
 * The converter's nice value (the engine runs at 0): about a third of the engine main thread's CPU weight when the two
 * share a CPU, so the engine stays responsive while a conversion still progresses within its deadline. Raising a
 * nice value needs no privilege.
 */
export const CONVERTER_NICE = 5;

export interface NiceProbe {
  platform: NodeJS.Platform;
  /** This process's thread ids (/proc/self/task). */
  threads: () => number[];
  getPriority: (tid: number) => number;
  setPriority: (tid: number, nice: number) => void;
}

const realNiceProbe: NiceProbe = {
  platform: process.platform,
  threads: () => fs.readdirSync('/proc/self/task').map(Number),
  getPriority: (tid) => os.getPriority(tid),
  setPriority: (tid, nice) => os.setPriority(tid, nice),
};

/**
 * Sets every thread of this process to at least `nice` (a Linux nice value is per thread, so the process id alone
 * would move only the main thread); never lowers one already above it. Not done off Linux. Never throws.
 */
export function lowerConverterPriority(nice = CONVERTER_NICE, probe: NiceProbe = realNiceProbe): NiceReport {
  if (probe.platform !== 'linux') return { checked: false, ok: true, reason: `platform=${probe.platform}` };
  try {
    const tids = probe.threads();
    for (const tid of tids) if (probe.getPriority(tid) < nice) probe.setPriority(tid, nice);
    const below = tids.filter((tid) => probe.getPriority(tid) < nice);
    return below.length ? { checked: true, ok: false, reason: `threads ${below.join(',')} below nice ${nice}` } : { checked: true, ok: true };
  } catch (err) {
    return { checked: true, ok: false, reason: (err as Error).message };
  }
}

/** Start serving: oom_score_adj, the priority, disconnect → exit, the canary, then the op loop. */
export function bootConverterChild(): void {
  try {
    fs.writeFileSync('/proc/self/oom_score_adj', '1000');
  } catch {
    // Best effort: not Linux, or not permitted. The data cap is the bound; this is the last line of defense.
  }
  const nice = lowerConverterPriority();
  process.on('disconnect', () => process.exit(0));
  const ops = childOps(process.env);
  const canary = rlimitCanary(Number(process.env[CONVERTER_DATA_CAP_ENV]));
  process.on('message', async (req: ParseRequest) => {
    const reply = await dispatch(ops, req);
    // Let the parse window's asynchronous close() finish before the next job starts.
    await new Promise<void>((resolve) => setImmediate(resolve));
    process.send?.(reply satisfies ChildMessage);
  });
  process.send?.({ ready: true, canary, nice } satisfies ChildMessage);
}

if (require.main === module && typeof process.send === 'function') bootConverterChild();
