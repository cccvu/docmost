import * as v8 from 'v8';
import * as vm from 'vm';
import * as Y from 'yjs';
import { markRowCovered } from '../page-write/reconcile-store';
import { processCpuMs, RemoteClient, syncFrame } from './collab-ingress.testkit';
import { attachReplicaLog } from './exact-replica-registry';
import { SocketLimitLog } from './socket-limit-log';
import { CollabUpdateGuard, type GuardDocument } from './update-guard';
import { gcPauses, openWorkWindow, type WorkBounds, type WorkClock } from './work-clock';

/**
 * Live's own apply on the real clocks (thread CPU, the v8 GC profiler): the live-cost backstop still blames a frame whose
 * live apply really burns CPU, and blames no one for a full GC inside live's apply, including the part of a major GC's
 * main-thread work the profiler does not report (#1662).
 */
const SERVER = '\u0000server'; // update-guard.ts: a rebuild charged to no one
const N1_BURN_MS = 250;
/** N2 is vacuous unless the pause alone would have tripped the raw rule: far past 4x a tiny frame's shadow + 50 ms. */
const N2_MIN_PAUSE_MS = 120;
let pages = 0;

function harness() {
  const base = new Y.Doc();
  base.clientID = 50;
  const [p, t] = [new Y.XmlElement('paragraph'), new Y.XmlText()];
  base.transact(() => {
    base.getXmlFragment('default').insert(0, [p]);
    p.insert(0, [t]);
    t.insert(0, 'hello');
  });
  const bytes = Y.encodeStateAsUpdate(base);
  const live = new Y.Doc() as GuardDocument & { name: string };
  live.name = `page.00000000-0000-4000-8000-${String(++pages).padStart(12, '0')}`;
  Y.applyUpdate(live, bytes);
  attachReplicaLog(live, bytes);
  markRowCovered(live, bytes);
  const logs: string[] = [];
  /** Every window's bounds, in order (per frame: the shadow's, then live's). */
  const windows: WorkBounds[] = [];
  const workClock: WorkClock = () => {
    const window = openWorkWindow();
    return { close: () => (windows.push(window.close()), windows[windows.length - 1]) };
  };
  const guard = new CollabUpdateGuard({
    mode: 'enforce',
    logger: { warn: (m: string) => logs.push(m) },
    limitLog: new SocketLimitLog({ warn: (m: string) => logs.push(m) }),
    now: () => 1_000_000, // a still wall clock: charges never refill, and none of these frames reach the burst
    cpuNow: processCpuMs,
    workClock,
    deadlines: { frame: 60_000, load: 60_000, probe: 60_000, mirror: 60_000 },
    schedule: () => ({ cancel: () => undefined }),
  });
  const send = (user: string, text: string): void => {
    const update = new RemoteClient(live).edit(live, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, text));
    const c = { readOnly: false, webSocket: { close: () => undefined }, context: { user: { id: user } } };
    guard.check({ connection: c, document: live, update: syncFrame(update), context: c.context });
    Y.applyUpdate(live, update, { source: 'connection', connection: c });
  };
  /** Runs `work` once, inside live's next transaction (an observer of it, before Yjs's cleanup). */
  const duringNextLiveApply = (work: () => void) => {
    const once = (tr: Y.Transaction) => {
      if ((tr.origin as { source?: unknown } | null)?.source !== 'connection') return;
      live.off('afterTransaction', once);
      work();
    };
    live.on('afterTransaction', once);
  };
  const liveCost = () => logs.filter((l) => l.startsWith('COLLAB_ORDER_DIVERGENCE ') && l.includes('live_cost'));
  return { live, guard, logs, windows, send, duringNextLiveApply, liveCost };
}

describe('the live-cost backstop on the real clocks', () => {
  it(`N1: a real ${N1_BURN_MS} ms CPU burn inside live's apply of a tiny frame is still blamed, and the next frame rebuilds`, () => {
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const h = harness();
    h.send('a', 'x'); // builds the shadow
    gc(); // no major cycle in flight: the burn's short-lived garbage meets young GCs only, which keep a lower bound (#1662)
    h.duringNextLiveApply(() => {
      const until = processCpuMs() + N1_BURN_MS;
      let spin = 0;
      while (processCpuMs() < until) spin++;
      expect(spin).toBeGreaterThan(0);
    });
    const profiler = new v8.GCProfiler();
    profiler.start();
    h.send('a', 'y');
    // the windows saw no major GC: one would zero a lower bound and fail the blame below for a reason not N1's
    expect({ majorGcInWindows: gcPauses(profiler.stop()?.statistics ?? []).major }).toEqual({ majorGcInWindows: false });
    const [shadow, live] = h.windows.slice(-2);
    expect(live.lo).toBeGreaterThan(4 * shadow.hi + 50); // the work clock kept the burn as work
    expect(h.liveCost()).toHaveLength(1);
    expect(h.guard.shadowDirtiedBy(h.live)).toBe('a');
    const before = h.guard.shadowOf(h.live);
    h.send('b', 'z');
    expect(h.guard.shadowOf(h.live)).not.toBe(before); // rebuilt (and verified) before it was used again
    expect(h.guard.shadowDirtiedBy(h.live)).toBeNull();
  });

  it('N3: a full GC inside live\'s apply, followed by main-thread work its profiler never reported, blames no one and still re-verifies', () => {
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const h = harness();
    h.send('a', 'x'); // builds the shadow
    // The tail of a major GC that V8 runs on the main thread outside the pause it reports (marking steps, the finishing
    // burst before the pause): injected as a real CPU burn right after a real full GC.
    h.duringNextLiveApply(() => {
      gc();
      const until = processCpuMs() + N1_BURN_MS;
      while (processCpuMs() < until);
    });
    h.send('a', 'y');
    const [shadow, live] = h.windows.slice(-2);
    expect(live.hi).toBeGreaterThan(4 * shadow.lo + 50); // the overrun is still seen
    expect(live.lo).toBe(0); // but no part of it is provably the frame's
    expect(h.liveCost()).toEqual([]);
    expect(h.guard.shadowDirtiedBy(h.live)).toBe(SERVER); // re-verified, the rebuild charged to no one
    const before = h.guard.shadowOf(h.live);
    h.send('b', 'z');
    expect(h.guard.shadowOf(h.live)).not.toBe(before); // rebuilt (and verified) before it was used again
  });

  it('N2: a real full GC pause inside live\'s apply blames no one', () => {
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc') as () => void;
    const h = harness();
    h.send('a', 'x'); // builds the shadow
    // Ballast so a full GC's main-thread pause is long: grown until one pause passes N2_MIN_PAUSE_MS (anti-vacuity).
    const ballast: unknown[][] = [];
    let pause = 0;
    try {
      for (let round = 0; round < 8 && pause < N2_MIN_PAUSE_MS; round++) {
        const chunk: unknown[] = [];
        for (let i = 0; i < 2_500_000; i++) chunk.push({ i }); // ~100 MB of small live objects
        ballast.push(chunk);
        h.duringNextLiveApply(() => {
          const started = processCpuMs();
          gc();
          pause = processCpuMs() - started;
        });
        h.send(`u${round}`, `g${round}`); // a user per round: each pause is still charged, and the burst is 2 s
        expect(h.liveCost()).toEqual([]);
        expect([null, SERVER]).toContain(h.guard.shadowDirtiedBy(h.live)); // never charged to the sender
      }
      expect(pause).toBeGreaterThanOrEqual(N2_MIN_PAUSE_MS);
      const [shadow, live] = h.windows.slice(-2);
      // the raw CPU span of live's apply would have tripped the old rule; its least work does not trip this one
      expect(pause).toBeGreaterThan(4 * shadow.hi + 50);
      expect(live.lo).toBeLessThanOrEqual(4 * shadow.hi + 50);
      expect(live.lo).toBe(0); // a major GC in the window: no lower bound
    } finally {
      ballast.length = 0;
      gc();
    }
  }, 120_000);
});
