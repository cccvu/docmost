import * as Y from 'yjs';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import { serverSchema } from '../page-write/prelim-content';
import { buildRefused, compactionRequest, isDraining, liveWedged, noteBuildFailed, registerInflight, resetBuildFailuresForTests, resetCompactionGapForTests, setCompactionClockForTests } from '../page-write/compaction-registry';
import { coveredRowDigest, markRowCovered, unloadCanCompact } from '../page-write/reconcile-store';
import { COMPACTION_ARM_DELAY_MS, COMPACTION_MIN_INTERVAL_MS } from './doc-bounds';
import { COLLAB_PAGE_COMPACTING_REASON } from './collab-reasons';
import { contentOf, processCpuMs, RemoteClient, renderLikeABrowser, step1Frame, syncFrame } from './collab-ingress.testkit';
import { ConflictScan, CONFLICT_SCAN_STEPS_PER_FRAME, installConflictScanMeter } from './conflict-scan';
import { rawUpdate, type RawId, type RawStruct } from './conflict-scan.testkit';
import { checkElement } from './content-rules';
import * as parentConsistency from './parent-consistency';
import { EXACT_REPLICA_CAPS, ExactReplicaLog } from './exact-replica';
import { attachReplicaLog, LOG_OUT_OF_ORDER, LOG_OVER_CAP, LOG_OVER_TOTAL, mutationGeneration, replicaLogDistrust, replicaLogOf, replicaLogTotal, setReplicaLogTotalForTests } from './exact-replica-registry';
import { isReloadStable, strictOrderDiff } from './order-parity';
import { SocketLimitLog } from './socket-limit-log';
import {
  COLLAB_REFUSAL_CODE,
  COLLAB_TRY_LATER_CODE,
  CollabUpdateGuard,
  ORDER_HOLD_MS,
  ORDER_STRIKE_WINDOW_MS,
  TRY_LATER_REASON,
  USER_COLLAB_CPU_BURST_MS,
  type DocCaps,
  type GuardDeadlines,
  type GuardDocument,
} from './update-guard';
import type { WorkBounds, WorkClock } from './work-clock';

/**
 * #840 (ADR 0036): the guard decides on an EXACT image of live. A shadow rebuilt by reload takes the order a reload
 * gives, not live's, so (T1, the harm evidence's own frames) a 6-byte delete would pass that leaves live's listItem
 * invalid by the guard's own rules, and a 16 KB frame would be metered at 999 steps while live walks 20,000,999.
 * Rebuilds keep a reload only when it strict-equals live and otherwise replay live's own inputs, verified by a strict
 * compare (the tripwire). Joiners are answered only when the page is reload-stable; unstable pages heal, and the users
 * whose items contradict their own origins are struck and, at two strikes, held at 1013 (T6). Every attack has a
 * control arm on an unguarded copy, and the reload rebuild's verdict is shown beside the exact one (T7's anti-vacuity:
 * with the rebuild reverted to a reload, the T1 specs fail; checked by mutation).
 */
const REFUSED = (rule: string) => `ccc:collab-update-refused:${rule}`;
const TRY_LATER = 'try-later';
const COMPACTING = 'compacting';
const A = 1000; // the attacker's client id

type Conn = { readOnly: boolean; webSocket: { close: jest.Mock }; context: { user: { id: string } } };
let pages = 0;
/**
 * Deadlines no loaded host reaches: these specs pin verdicts. deadline.spec.ts covers the runner;
 * yjs-cost-vectors.spec.ts and relay-claims.spec.ts cover the guard's deadline handling.
 */
const GENEROUS_DEADLINES: GuardDeadlines = { frame: 60_000, load: 60_000, probe: 60_000, mirror: 60_000 };
/** The timeout of a test measured heavy (its solo time, ×10, floored at 30 s), so a loaded host does not time it out. */
const HEAVY_TEST_MS = 30_000;

/**
 * Compaction arms at COMPACTION_ARM_DELAY_MS of process uptime. Every spec here runs unarmed (a heal cannot start
 * yet: try-later) unless its describe pins an armed clock, so no verdict depends on how long the jest process has
 * been up. The wall clock stays the process's own, as the registry's default.
 */
let restoreUnarmedClock: () => void;
beforeEach(() => {
  restoreUnarmedClock = setCompactionClockForTests({ now: () => Date.now(), uptimeMs: () => 0 });
});
afterEach(() => restoreUnarmedClock());

function harness(opts: { base?: Y.Doc; bytes?: Uint8Array; attach?: boolean; caps?: Partial<DocCaps>; deadlines?: Partial<GuardDeadlines>; now?: () => number; cpuNow?: () => number; workClock?: WorkClock; guard?: CollabUpdateGuard; name?: string } = {}) {
  const live = new Y.Doc() as GuardDocument & { name: string };
  live.name = opts.name ?? `page.00000000-0000-4000-8000-${String(++pages).padStart(12, '0')}`;
  const bytes = opts.bytes ?? Y.encodeStateAsUpdate(opts.base ?? listPage().doc);
  Y.applyUpdate(live, bytes);
  if (opts.attach) attachReplicaLog(live, bytes); // what the persistence load does
  // #827: the load covers its row bytes (loadStoredYdoc), so an unload can compact it and a heal may drain
  markRowCovered(live, bytes);
  const logs: string[] = [];
  const limitLogs: string[] = [];
  const guard =
    opts.guard ??
    new CollabUpdateGuard({
      mode: 'enforce',
      logger: { warn: (m: string) => logs.push(m) },
      limitLog: new SocketLimitLog({ warn: (m: string) => limitLogs.push(m) }),
      now: opts.now,
      cpuNow: opts.cpuNow,
      workClock: opts.workClock,
      caps: opts.caps,
      deadlines: { ...GENEROUS_DEADLINES, ...opts.deadlines },
      schedule: () => ({ cancel: () => undefined }), // probes run only by `probeNow`
    });
  const conn = (id: string, readOnly = false): Conn => ({ readOnly, webSocket: { close: jest.fn() }, context: { user: { id } } });
  let lastLiveMs = 0;
  /** One frame through the guard; when it passes, applied as Hocuspocus 4.7.1 applies it (the connection as origin). */
  const deliver = (c: Conn, frame: Uint8Array, apply?: Uint8Array): string => {
    try {
      guard.check({ connection: c, document: live, update: frame, context: c.context });
    } catch (err: any) {
      if (err?.code === COLLAB_TRY_LATER_CODE && err?.reason === TRY_LATER_REASON) return TRY_LATER;
      if (err?.code === COLLAB_TRY_LATER_CODE && err?.reason === COLLAB_PAGE_COMPACTING_REASON) return COMPACTING; // #847: drained to heal
      expect(err).toEqual({ code: COLLAB_REFUSAL_CODE, reason: expect.any(String) });
      return err.reason;
    }
    if (apply) {
      const t0 = processCpuMs();
      Y.applyUpdate(live, apply, { source: 'connection', connection: c });
      lastLiveMs = processCpuMs() - t0;
    }
    return 'applied';
  };
  const send = (c: Conn, update: Uint8Array) => deliver(c, syncFrame(update), update);
  /** A provider opening the page: its Step1 (an empty state vector: a fresh tab). */
  const join = (c: Conn) => deliver(c, step1Frame(new Y.Doc()));
  const divergence = () => logs.filter((l) => l.startsWith('COLLAB_ORDER_DIVERGENCE ')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
  const limits = () => limitLogs.map((l) => JSON.parse(l.slice(l.indexOf('{'))).limit);
  return { live, guard, logs, limitLogs, conn, deliver, send, join, divergence, limits, liveMs: () => lastLiveMs };
}

/** `default` > [bulletList > listItem > paragraph "keep me", paragraph "other honest block"], by client 50. */
function listPage() {
  const doc = new Y.Doc();
  doc.clientID = 50;
  const f = doc.getXmlFragment('default');
  const [bl, li, p, t, q, qt] = [new Y.XmlElement('bulletList'), new Y.XmlElement('listItem'), new Y.XmlElement('paragraph'), new Y.XmlText(), new Y.XmlElement('paragraph'), new Y.XmlText()];
  doc.transact(() => {
    f.insert(0, [bl, q]);
    bl.insert(0, [li]);
    li.insert(0, [p]);
    p.insert(0, [t]);
    t.insert(0, 'keep me');
    q.insert(0, [qt]);
    qt.insert(0, 'other honest block');
  });
  return { doc, pA: idOf(p) };
}
const countStructs = (doc: Y.Doc) => [...doc.store.clients.values()].reduce((n, structs) => n + structs.length, 0);
const idOf = (type: Y.AbstractType<any>): RawId => [type._item!.id.client, type._item!.id.clock];
const el = (name: string) => new Y.ContentType(new Y.XmlElement(name));
const listItemOf = (doc: Y.Doc) => ((doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlElement);
const childNames = (doc: Y.Doc) => listItemOf(doc).toArray().map((c) => (c as Y.XmlElement).nodeName);
const reloadOf = (doc: Y.Doc) => {
  const r = new Y.Doc({ gc: doc.gc });
  Y.applyUpdate(r, Y.encodeStateAsUpdate(doc));
  return r;
};
const applied = (doc: Y.Doc, update: Uint8Array) => {
  Y.applyUpdate(doc, update);
  return doc;
};
/** An exact copy of live: its replay log rebuilt (a reload is NOT one: that is the point). */
const exactCopy = (live: Y.Doc) => {
  const copy = replicaLogOf(live)!.rebuild({ gc: live.gc });
  expect(strictOrderDiff(copy, live)).toBeNull();
  return copy;
};

/**
 * F1 (78 bytes, the harm evidence's frame): after the listItem's paragraph pA, a deleted run A:0-5, then a bulletList
 * with origin A:5 and rightOrigin A:3 (its own run: the rightOrigin's split shortens the struct the origin was read
 * from), its listItem > paragraph, and a paragraph between A:4 and A:5. Live: [pA, bulletList, paragraph]; a reload:
 * [pA, paragraph, bulletList]. Valid in both, unstable.
 */
function f1(pA: RawId, client = A): Uint8Array {
  return rawUpdate([
    {
      client,
      clock: 0,
      structs: [
        { origin: pA, right: null, content: new Y.ContentDeleted(6) },
        { origin: [client, 5], right: [client, 3], content: el('bulletList') },
        { origin: null, right: null, parent: [client, 6], content: el('listItem') },
        { origin: null, right: null, parent: [client, 7], content: el('paragraph') },
        { origin: [client, 4], right: [client, 5], content: el('paragraph') },
      ] as RawStruct[],
    },
  ]);
}
/** F2 (6 bytes): delete pA. On live the listItem is left [bulletList, paragraph]: invalid ("paragraph block*"). */
const f2 = (pA: RawId) => rawUpdate([], [{ client: pA[0], ranges: [[pA[1], 1]] }]);
/** A frame the SHADOW step refuses (a paragraph inside pA), so the shadow is left dirty and the next frame rebuilds it. */
const refusedInShadow = (live: Y.Doc) => new RemoteClient(live).edit(live, (f) => {
  const pA = ((f.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement;
  pA.insert(0, [new Y.XmlElement('paragraph')]);
});
/** FW: a comb of `n` paragraphs after A:5 (each after the last); on live it hangs after A:5, on a reload after A:6. */
const fw = (n: number, client = 2000) =>
  rawUpdate([{ client, clock: 0, structs: Array.from({ length: n }, (_, i): RawStruct => ({ origin: i ? [client, i - 1] : [A, 5], right: null, content: el('paragraph') })) }]);
/** FZ: `k` paragraphs between A:5 and A:6 (adjacent on a reload; on live the whole comb lies between): k x n steps on live. */
const fz = (k: number, client = 3000) =>
  rawUpdate([{ client, clock: 0, structs: Array.from({ length: k }, (): RawStruct => ({ origin: [A, 5], right: [A, 6], content: el('paragraph') })) }]);
/** An honest edit of the second root paragraph. */
const honestEdit = (live: Y.Doc, s = 'x') => new RemoteClient(live).edit(live, (f) => ((f.get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, s));
/** Walk steps of `frame` on `doc` (applied; unbounded: the control arm's count). */
const stepsOn = (doc: Y.Doc, frame: Uint8Array) => {
  const scan = new ConflictScan(doc, false, Infinity);
  installConflictScanMeter(Y).metered(scan, () => Y.applyUpdate(doc, frame));
  return scan.steps;
};

describe('#840 T1: the harm sequence through the real guard', () => {
  it('F1, any refused frame, then a 6-byte delete: REFUSED schema (control: live is left invalid; the reload rebuild accepted it)', () => {
    const { doc: base, pA } = listPage();
    const s = harness({ base });
    expect(s.send(s.conn('attacker'), f1(pA))).toBe('applied');
    expect(f1(pA).length).toBe(78);
    expect(childNames(s.live)).toEqual(['paragraph', 'bulletList', 'paragraph']);
    expect(childNames(reloadOf(s.live))).toEqual(['paragraph', 'paragraph', 'bulletList']); // the old rebuild's order
    expect(s.send(s.conn('attacker'), refusedInShadow(s.live))).toBe(REFUSED('schema'));
    const F2 = f2(pA);
    expect(F2.length).toBe(6);
    // control: the reload rebuild's verdict (valid) and live's (invalid by the guard's own rules)
    expect(checkElement(listItemOf(applied(reloadOf(s.live), F2))).ok).toBe(true);
    const control = applied(exactCopy(s.live), F2);
    expect(checkElement(listItemOf(control))).toMatchObject({ ok: false, violation: { rule: 'schema', node: 'listItem' } });
    expect(childNames(control)).toEqual(['bulletList', 'paragraph']);
    // treatment
    const before = Y.encodeStateAsUpdate(s.live);
    expect(s.send(s.conn('attacker-2'), F2)).toBe(REFUSED('schema'));
    expect(Buffer.from(Y.encodeStateAsUpdate(s.live)).equals(Buffer.from(before))).toBe(true);
    expect(strictOrderDiff(s.guard.shadowOf(s.live)!, s.live)).not.toBeNull(); // it holds the refused F2: dirty again
    expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied'); // and a co-editor goes on
    expect(strictOrderDiff(s.guard.shadowOf(s.live)!, s.live)).toBeNull(); // rebuilt exact (by replay: live is unstable)
    expect(s.divergence()).toEqual([]);
  });

  it('FZ over a 20,000-paragraph comb trips the 1M-step cap on the exact shadow; a smaller FZ is charged at least live\'s apply', () => {
    const { doc: base, pA } = listPage();
    const s = harness({ base, caps: { children: 1_000_000, structs: 1_000_000 }, now: () => 1_000_000, cpuNow: processCpuMs });
    expect(s.send(s.conn('attacker'), f1(pA))).toBe('applied');
    expect(s.send(s.conn('attacker'), refusedInShadow(s.live))).toBe(REFUSED('schema'));
    expect(s.send(s.conn('comb'), fw(20_000))).toBe('applied'); // the rebuild before it replays (live is unstable)
    const FZ = fz(1_000);
    expect(FZ.length).toBeLessThan(20_000); // ~18 KB
    // control: the same frame, metered on a reload (the old rebuild) and on an exact copy of live
    expect(stepsOn(reloadOf(s.live), fz(60))).toBeLessThan(100);
    expect(stepsOn(exactCopy(s.live), fz(60))).toBeGreaterThan(CONFLICT_SCAN_STEPS_PER_FRAME); // 60 x 20,000
    const before = Y.encodeStateVector(s.live);
    expect(s.send(s.conn('z'), FZ)).toBe(REFUSED('conflict-scan'));
    expect(Buffer.from(Y.encodeStateVector(s.live)).equals(Buffer.from(before))).toBe(true);
    expect(s.logs.find((l) => l.includes('"rule":"conflict-scan"'))).toMatch(/"steps":10000\d\d/);
    // 40 x 20,000 = 800,000 steps: under the cap, accepted; its sender pays for live's apply as well as the shadow's
    expect(s.send(s.conn('z2'), fz(40, 3100))).toBe('applied');
    const charged = USER_COLLAB_CPU_BURST_MS - s.guard.cpuBalance('z2');
    expect(s.liveMs()).toBeGreaterThan(5);
    expect(charged).toBeGreaterThanOrEqual(s.liveMs());
    expect(strictOrderDiff(exactCopy(s.live), s.live)).toBeNull();
  }, HEAVY_TEST_MS);
});

describe('#840 the rebuild: reload when it is live, replay otherwise, and the tripwire', () => {
  /** A paragraph "abcdef" (one struct by client 1) and S1: 'X' with origin 1:5 and rightOrigin 1:3. Live "abcXdef"; a
   *  reload "abcdefX"; a reload of that "abcXdef" again (S1 flips on every reload). */
  function s1Page() {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const p = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    doc.transact(() => {
      doc.getXmlFragment('default').insert(0, [p]);
      p.insert(0, [t]);
      t.insert(0, 'abcdef');
    });
    const first = (t as any)._start.id.clock as number;
    const s1 = rawUpdate([{ client: 2, clock: 0, structs: [{ origin: [1, first + 5], right: [1, first + 3], content: new Y.ContentString('X') }] }]);
    return { doc, s1 };
  }
  const textOf = (doc: Y.Doc) => ((doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).toString();

  it('a page loaded from unstable bytes (a legacy row): with the load bytes attached its writers go on; with none, they wait and it heals', () => {
    const { doc, s1 } = s1Page();
    Y.applyUpdate(doc, s1);
    const stored = Y.encodeStateAsUpdate(doc);
    for (const attach of [true, false]) {
      const s = harness({ bytes: stored, attach });
      expect(textOf(s.live)).toBe('abcdefX');
      expect(isReloadStable(s.live).stable).toBe(false);
      const result = s.send(s.conn('editor'), honestEdit2(s.live));
      if (attach) {
        expect(result).toBe('applied');
        expect(strictOrderDiff(s.guard.shadowOf(s.live)!, s.live)).toBeNull();
        expect(s.divergence()).toEqual([]);
      } else {
        expect(result).toBe(TRY_LATER); // no exact shadow can be built: fail closed, retryable
        expect(s.limits()).toContain('order_divergence');
        expect(s.divergence()).toEqual([expect.objectContaining({ where: 'rebuild', outcome: 'log_untrusted', suspects: [] })]);
        expect(compactionRequest(s.live)).toMatchObject({ reason: 'order_divergence' });
        expect(s.send(s.conn('editor'), honestEdit2(s.live))).toBe(TRY_LATER); // until it heals
      }
    }
  });
  const honestEdit2 = (live: Y.Doc) => new RemoteClient(live).edit(live, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'y'));

  it('T7 (planted nondeterminism): a replay that differs from live fires the tripwire: writers and joiners wait, the page heals', () => {
    const { doc: base, pA } = listPage();
    const s = harness({ base });
    expect(s.send(s.conn('attacker'), f1(pA))).toBe('applied');
    expect(s.send(s.conn('attacker'), refusedInShadow(s.live))).toBe(REFUSED('schema'));
    const real = ExactReplicaLog.prototype.rebuild;
    const spy = jest.spyOn(ExactReplicaLog.prototype, 'rebuild').mockImplementation(function (this: ExactReplicaLog, opts, into) {
      const doc = real.call(this, opts, into);
      doc.getMap('planted').set('k', 1); // what a yjs bump that changed integration would look like: a replay that is not live
      return doc;
    });
    try {
      expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe(TRY_LATER);
      expect(s.divergence()).toEqual([expect.objectContaining({ where: 'rebuild', outcome: 'tripwire', suspects: ['attacker'] })]);
      expect(replicaLogDistrust(s.live)).toBe('tripwire');
      expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
      expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe(TRY_LATER);
      expect(compactionRequest(s.live)).toMatchObject({ reason: 'order_divergence' });
    } finally {
      spy.mockRestore();
    }
  });

  it('a reload-stable page rebuilds from a reload and advances the log\'s checkpoint (the log stays one store debounce long)', () => {
    const s = harness({ attach: true });
    for (let i = 0; i < 5; i++) expect(s.send(s.conn('editor'), honestEdit(s.live, `${i}`))).toBe('applied');
    expect(replicaLogOf(s.live)!.entries).toBe(5);
    expect(s.send(s.conn('attacker'), refusedInShadow(s.live))).toBe(REFUSED('schema'));
    expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied');
    expect(replicaLogOf(s.live)!.entries).toBe(1); // the rebuild's reload was live: the checkpoint moved to it
    expect(strictOrderDiff(exactCopy(s.live), s.live)).toBeNull();
  });

  it('frames live applies out of the order the guard accepted them in: the shadow is rebuilt and verified before the next frame', () => {
    const s = harness({ attach: true });
    const [a, b] = [s.conn('a'), s.conn('b')];
    const fa = honestEdit(s.live, 'aaa');
    const fb = new RemoteClient(s.live).edit(s.live, (f) => (f.get(1) as Y.XmlElement).setAttribute('textAlign', 'center'));
    expect(s.deliver(a, syncFrame(fa))).toBe('applied'); // accepted, not applied yet
    expect(s.deliver(b, syncFrame(fb))).toBe('applied');
    Y.applyUpdate(s.live, fb, { source: 'connection', connection: b }); // b's first: not the order the shadow took
    Y.applyUpdate(s.live, fa, { source: 'connection', connection: a });
    expect(replicaLogDistrust(s.live)).toBe(LOG_OUT_OF_ORDER);
    const shadowBefore = s.guard.shadowOf(s.live);
    expect(s.join(s.conn('reader', true))).toBe('applied'); // a join re-verifies first too
    expect(s.guard.shadowOf(s.live)).not.toBe(shadowBefore); // rebuilt (its reload was live: the log re-armed)
    expect(replicaLogOf(s.live)).not.toBeNull();
    expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied');
    expect(strictOrderDiff(s.guard.shadowOf(s.live)!, s.live)).toBeNull();
    expect(s.divergence()).toEqual([]);
  });

  it('the log never outgrows its cap: an entry that does not fit drops it, and the next frame checkpoints (stable) or heals (not)', () => {
    // Insert-then-delete keeps the page tiny while every inserted byte stays in the log: no cap of the page sees it.
    const MiB = 1024 * 1024;
    const s = harness({ attach: true, cpuNow: () => 0 });
    const editor = s.conn('editor');
    let peak = 0;
    let overs = 0;
    for (let i = 0; i < 10; i++) {
      const big = 'y'.repeat(MiB);
      const insert = () => honestEdit(s.live, big);
      const remove = () => new RemoteClient(s.live).edit(s.live, (f) => ((f.get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(0, MiB));
      for (const frame of [insert, remove]) {
        expect(s.send(editor, frame())).toBe('applied');
        // past its caps the registry stops trusting it (its bytes go); the next frame re-arms it from a stable reload
        if (replicaLogDistrust(s.live) === LOG_OVER_CAP) overs++;
        peak = Math.max(peak, replicaLogOf(s.live)?.retained ?? 0);
      }
    }
    expect(overs).toBeGreaterThan(0); // anti-vacuity: it did reach the cap
    expect(peak).toBeGreaterThan(4 * MiB);
    expect(peak).toBeLessThanOrEqual(EXACT_REPLICA_CAPS.maxBytes); // retained, by capacity: no doubling past the cap
    expect(s.send(editor, honestEdit(s.live))).toBe('applied');
    expect(replicaLogOf(s.live)!.bytes).toBeLessThan(EXACT_REPLICA_CAPS.maxBytes);
    expect(strictOrderDiff(exactCopy(s.live), s.live)).toBeNull();
    expect(s.divergence()).toEqual([]);
  }, HEAVY_TEST_MS);
});

describe('#840 the process total of replay logs (#679: native memory)', () => {
  it('many pages growing past the total stay within it; each distrusted log re-arms at its next frame (stable) or the page heals (not)', () => {
    const KiB = 1024;
    const LIMIT = 512 * KiB;
    const restore = setReplicaLogTotalForTests(LIMIT);
    try {
      const logs: string[] = [];
      const guard = new CollabUpdateGuard({
        mode: 'enforce',
        deadlines: GENEROUS_DEADLINES,
        logger: { warn: (m: string) => logs.push(m) },
        limitLog: new SocketLimitLog({ warn: () => undefined }),
        cpuNow: () => 0,
        schedule: () => ({ cancel: () => undefined }),
      });
      const stable = Array.from({ length: 10 }, () => harness({ attach: true, guard }));
      // a legacy unstable row, its load bytes attached: its writers go on (replay) until its log is distrusted
      const unstableRow = (() => {
        const doc = new Y.Doc();
        doc.clientID = 1;
        const p = new Y.XmlElement('paragraph');
        const t = new Y.XmlText();
        doc.transact(() => {
          doc.getXmlFragment('default').insert(0, [p, new Y.XmlElement('paragraph')]);
          p.insert(0, [t]);
          t.insert(0, 'abcdef');
          (doc.getXmlFragment('default').get(1) as Y.XmlElement).insert(0, [new Y.XmlText()]);
        });
        const first = (t as any)._start.id.clock as number;
        Y.applyUpdate(doc, rawUpdate([{ client: 2, clock: 0, structs: [{ origin: [1, first + 5], right: [1, first + 3], content: new Y.ContentString('X') }] }]));
        return Y.encodeStateAsUpdate(doc);
      })();
      const shaky = harness({ bytes: unstableRow, attach: true, guard });
      expect(isReloadStable(shaky.live).stable).toBe(false);
      const pages = [...stable.map((p) => ({ p, size: 24 * KiB })), { p: shaky, size: 64 * KiB }];
      let peak = 0;
      let rearmed = 0;
      let healed = false;
      for (let round = 0; round < 12; round++) {
        for (const { p, size } of pages) {
          const editor = p.conn('editor');
          const was = replicaLogDistrust(p.live);
          const result = p.send(editor, honestEdit(p.live, 'w'.repeat(size)));
          peak = Math.max(peak, replicaLogTotal());
          if (was !== LOG_OVER_TOTAL) continue;
          // the frame after the distrust re-verified the page first
          if (p === shaky) {
            expect(result).toBe(TRY_LATER);
            const lines = logs.filter((l) => l.startsWith('COLLAB_ORDER_DIVERGENCE ')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
            expect(lines).toContainEqual(expect.objectContaining({ where: 'rebuild', outcome: 'log_over_total' }));
            expect(compactionRequest(p.live)).toMatchObject({ reason: 'order_divergence' });
            healed = true;
          } else {
            expect(result).toBe('applied');
            expect(replicaLogOf(p.live)).not.toBeNull(); // re-armed from the stable reload
            expect(strictOrderDiff(exactCopy(p.live), p.live)).toBeNull();
            rearmed++;
          }
        }
      }
      expect(rearmed).toBeGreaterThan(5); // anti-vacuity: the total was reached and stable pages re-armed
      expect(healed).toBe(true);
      expect(peak).toBeLessThanOrEqual(LIMIT);
    } finally {
      restore();
    }
  }, HEAVY_TEST_MS);
});

describe('#840 new rules: parent-split and keyed-split (#847) are refused 4422', () => {
  it('a keyed item holding two values (#847 M2): refused keyed-split (control: split by a delete, it wedges live\'s cleanup)', () => {
    const { doc: base } = listPage();
    const s = harness({ base });
    const q = s.live.getXmlFragment('default').get(1) as Y.XmlElement;
    const k1 = rawUpdate([{ client: 9, clock: 0, structs: [{ origin: null, right: null, parent: idOf(q), sub: 'textAlign', content: new Y.ContentAny(['left', 'center']) }] }]);
    const k2 = rawUpdate([], [{ client: 9, ranges: [[1, 1]] }]);
    // control: k1, then a delete of its second value, then an honest delete of the paragraph: Item.gc throws in cleanup
    const control = new Y.Doc();
    Y.applyUpdate(control, Y.encodeStateAsUpdate(s.live));
    Y.applyUpdate(control, k1);
    Y.applyUpdate(control, k2);
    expect(() => control.getXmlFragment('default').delete(1, 1)).toThrow();
    expect((control as any)._transactionCleanups.length).toBeGreaterThan(0); // wedged for good
    // treatment: both shapes, as two frames and as one
    expect(s.send(s.conn('attacker'), k1)).toBe(REFUSED('keyed-split'));
    const both = rawUpdate([{ client: 9, clock: 0, structs: [{ origin: null, right: null, parent: idOf(q), sub: 'textAlign', content: new Y.ContentAny(['left', 'center']) }] }], [{ client: 9, ranges: [[1, 1]] }]);
    expect(s.send(s.conn('attacker'), both)).toBe(REFUSED('keyed-split'));
    // honest attribute writes pass
    expect(s.send(s.conn('editor'), new RemoteClient(s.live).edit(s.live, (f) => (f.get(1) as Y.XmlElement).setAttribute('textAlign', 'center')))).toBe('applied');
    expect(s.live.getXmlFragment('default').delete(1, 1)).toBeUndefined();
  });

  it('an item re-sent with an origin in another text is linked beside the first (a foreign left): refused cross-list, the rule that shape always gets', () => {
    const base = new Y.Doc();
    base.clientID = 1;
    const [p, c, pt, ct] = [new Y.XmlElement('paragraph'), new Y.XmlElement('codeBlock'), new Y.XmlText(), new Y.XmlText()];
    base.transact(() => {
      base.getXmlFragment('default').insert(0, [p, c]);
      p.insert(0, [pt]);
      c.insert(0, [ct]);
      pt.insert(0, 'one');
      ct.insert(0, 'two');
    });
    const s = harness({ base });
    const q = new RemoteClient(s.live, 777);
    expect(s.send(s.conn('attacker'), q.edit(s.live, (f) => ((f.get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(3, 'q')))).toBe('applied');
    const o = (pt as any)._start.id as Y.ID; // 'one' is one struct
    const split = rawUpdate([{ client: 777, clock: 0, structs: [{ origin: [o.client, o.clock + 2], right: null, content: new Y.ContentString('zb') }] }]);
    // #781 lineage's per-struct `cross-list` names a foreign left first; #840's walk names only a foreign right
    // `parent-split` (parent-consistency.spec.ts has that shape), so the same frame never gets two reasons
    expect(s.send(s.conn('attacker'), split)).toBe(REFUSED('cross-list'));
  });

  it('the post-integrate walk names its hit by side: a foreign left is cross-list (a legacy item reaches only it), a foreign right parent-split', () => {
    // A legacy pending item with a foreign left is report-only in the per-struct rules, so only the walk refuses it; it
    // must refuse it under the rule that shape gets everywhere else. The walk's own hits are pinned in
    // parent-consistency.spec.ts (both sides); here, what the guard answers for each.
    for (const [side, rule] of [['left', 'cross-list'], ['right', 'parent-split']] as const) {
      const s = harness();
      const spy = jest.spyOn(parentConsistency, 'parentConsistencyViolation').mockReturnValue({ client: 1, clock: 0, side });
      try {
        expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe(REFUSED(rule));
      } finally {
        spy.mockRestore();
      }
      expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied'); // control: the same kind of frame, no hit
    }
  });
});

describe('#840 the join gate: a joiner is answered only from a reload-stable page', () => {
  it('a stable page is answered; checked once per mutation of the page; F1 makes it unstable: 1013, logged, the sender struck, it heals', () => {
    const { doc: base, pA } = listPage();
    const s = harness({ base });
    const encode = jest.spyOn(Y, 'encodeStateAsUpdate');
    try {
      expect(s.join(s.conn('reader', true))).toBe('applied');
      const after = encode.mock.calls.length;
      expect(s.join(s.conn('reader-2', true))).toBe('applied');
      expect(encode.mock.calls.length).toBe(after); // cached: nothing changed since
      expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied');
      expect(s.join(s.conn('reader-3', true))).toBe('applied');
      expect(encode.mock.calls.length).toBeGreaterThan(after); // a mutation: checked again
    } finally {
      encode.mockRestore();
    }
    expect(s.send(s.conn('attacker'), f1(pA))).toBe('applied');
    expect(s.guard.suspectsOf(s.live)).toEqual(['attacker']); // A:6's origin lies to its right
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    expect(s.limits()).toContain('order_divergence');
    expect(s.divergence()).toEqual([expect.objectContaining({ where: 'join', outcome: 'unstable', suspects: ['attacker'] })]);
    expect(compactionRequest(s.live)).toMatchObject({ reason: 'order_divergence', userId: 'attacker' });
    expect(s.guard.suspectsOf(s.live)).toEqual([]); // struck once: the suspicion is spent
    expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied'); // writers are not refused for it
  });

  it('a reconnect storm of empty Step2s (each a live transaction) leaves the join cached: nothing a joiner gets changed', async () => {
    const s = harness();
    expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied');
    await new Promise((r) => setImmediate(r));
    expect(s.join(s.conn('reader', true))).toBe('applied');
    const empty = Y.encodeStateAsUpdate(new Y.Doc());
    const encodes = jest.spyOn(Y, 'encodeStateAsUpdate');
    try {
      for (let i = 0; i < 5; i++) {
        const writer = s.conn(`writer-${i}`);
        expect(s.deliver(writer, syncFrame(empty, 1), empty)).toBe('applied');
        expect(s.join(writer)).toBe('applied');
      }
      expect(encodes).not.toHaveBeenCalled();
      expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied'); // a real change: checked again
      expect(s.join(s.conn('reader-2', true))).toBe('applied');
      expect(encodes).toHaveBeenCalled();
    } finally {
      encodes.mockRestore();
    }
  });

  it('the check covers the frames in flight (the joiner\'s Step2 is encoded after they apply): live alone is stable', () => {
    const { doc: base, pA } = listPage();
    const s = harness({ base });
    const attacker = s.conn('attacker');
    const frame = f1(pA);
    expect(s.deliver(attacker, syncFrame(frame))).toBe('applied'); // accepted, not applied yet
    expect(isReloadStable(s.live).stable).toBe(true);
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    Y.applyUpdate(s.live, frame, { source: 'connection', connection: attacker });
    expect(isReloadStable(s.live).stable).toBe(false); // what the joiner would have been served
  });

  it('with a frame in flight both orders are checked: live unstable and the shadow stable is not answered either', () => {
    // A legacy unstable row (S1 in the first paragraph), its load bytes attached; a writer's frame deletes that paragraph.
    // Live plus the frame reloads stable, live alone does not: a joiner whose Step2 is encoded before the frame applies
    // builds a reload of live.
    const doc = new Y.Doc();
    doc.clientID = 1;
    const p = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    const q = new Y.XmlElement('paragraph');
    doc.transact(() => {
      doc.getXmlFragment('default').insert(0, [p, q]);
      p.insert(0, [t]);
      t.insert(0, 'abcdef');
      q.insert(0, [new Y.XmlText('other')]);
    });
    const first = (t as any)._start.id.clock as number;
    Y.applyUpdate(doc, rawUpdate([{ client: 2, clock: 0, structs: [{ origin: [1, first + 5], right: [1, first + 3], content: new Y.ContentString('X') }] }]));
    const s = harness({ bytes: Y.encodeStateAsUpdate(doc), attach: true });
    expect(isReloadStable(s.live).stable).toBe(false);
    const editor = s.conn('editor');
    const drop = new RemoteClient(s.live).edit(s.live, (f) => f.delete(0, 1));
    expect(s.deliver(editor, syncFrame(drop))).toBe('applied'); // accepted, not applied yet
    expect(isReloadStable(s.guard.shadowOf(s.live)!).stable).toBe(true); // live plus the frame: stable
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER); // live alone is not
    expect(s.divergence()).toEqual([expect.objectContaining({ where: 'join', outcome: 'unstable' })]);
    Y.applyUpdate(s.live, drop, { source: 'connection', connection: editor });
    // control: a stable page with an honest frame in flight is answered (both orders reload into themselves)
    const ok = harness();
    const writer = ok.conn('writer');
    const edit = honestEdit(ok.live);
    expect(ok.deliver(writer, syncFrame(edit))).toBe('applied');
    expect(ok.join(ok.conn('reader', true))).toBe('applied');
    Y.applyUpdate(ok.live, edit, { source: 'connection', connection: writer });
  });

  it('a join that must rebuild while a frame is in flight still checks live plus that frame (the rebuild\'s reload is live alone)', () => {
    const { doc: base, pA } = listPage();
    const s = harness({ base });
    const attacker = s.conn('attacker');
    const frame = f1(pA);
    expect(s.deliver(attacker, syncFrame(frame))).toBe('applied'); // accepted, not applied yet
    expect(s.deliver(s.conn('other'), syncFrame(refusedInShadow(s.live)))).toBe(REFUSED('schema')); // dirty: the join rebuilds
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    Y.applyUpdate(s.live, frame, { source: 'connection', connection: attacker });
  });

  it('no suspects (a legacy unstable row): the joiner waits and the page heals; nobody is struck', () => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const p = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    doc.transact(() => {
      doc.getXmlFragment('default').insert(0, [p]);
      p.insert(0, [t]);
      t.insert(0, 'abcdef');
    });
    const first = (t as any)._start.id.clock as number;
    Y.applyUpdate(doc, rawUpdate([{ client: 2, clock: 0, structs: [{ origin: [1, first + 5], right: [1, first + 3], content: new Y.ContentString('X') }] }]));
    const stored = Y.encodeStateAsUpdate(doc);
    const s = harness({ bytes: stored, attach: true });
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    expect(s.divergence()).toEqual([expect.objectContaining({ where: 'join', suspects: [] })]);
    expect(s.divergence()[0].structs).toBe(countStructs(s.live)); // live's, not the unmeasured shadow's 0
    expect(s.divergence()[0].structs).toBeGreaterThan(0);
    expect(s.guard.shadowOf(s.live)).toBeNull(); // checked on live itself (below)
  });

  it('a page only readers open builds no shadow: the join checks live itself, once per mutation', () => {
    const s = harness();
    expect(s.join(s.conn('reader', true))).toBe('applied');
    expect(s.guard.shadowOf(s.live)).toBeNull(); // no page-sized copy (nor its mirror) for a page nobody writes
    expect(replicaLogOf(s.live)).not.toBeNull(); // the stable join was a checkpoint (the log was never attached)
    const encodes = jest.spyOn(Y, 'encodeStateAsUpdate');
    try {
      expect(s.join(s.conn('reader-2', true))).toBe('applied');
      expect(encodes).not.toHaveBeenCalled(); // nothing changed: cached
      const root = s.live.getXmlFragment('default');
      root.insert(root.length, [new Y.XmlElement('paragraph')]); // a server-local write
      expect(s.join(s.conn('reader-3', true))).toBe('applied');
      expect(encodes).toHaveBeenCalledTimes(1);
    } finally {
      encodes.mockRestore();
    }
    expect(s.guard.shadowOf(s.live)).toBeNull();
    expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied'); // the first writer frame builds it
    expect(s.guard.shadowOf(s.live)).not.toBeNull();
  });

  it('an unstable verdict is kept for its key: joiners of a page waiting for its heal cost no reload; a change checks again', () => {
    const { doc: base, pA } = listPage();
    const s = harness({ base });
    expect(s.send(s.conn('attacker'), f1(pA))).toBe('applied');
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER); // found unstable (the heal cannot start yet: not armed)
    expect(s.divergence()).toHaveLength(1);
    const encodes = jest.spyOn(Y, 'encodeStateAsUpdate');
    try {
      for (let i = 0; i < 5; i++) expect(s.join(s.conn(`reader-${i}`, true))).toBe(TRY_LATER);
      expect(encodes).not.toHaveBeenCalled(); // the same key: the same answer, no page-sized reload per reconnect
      expect(s.limits().filter((l) => l === 'order_divergence')).toHaveLength(6); // each joiner still told why
      expect(s.divergence()).toHaveLength(1); // logged (and struck) once for the episode
      expect(compactionRequest(s.live)).toMatchObject({ reason: 'order_divergence', userId: 'attacker' }); // still asked for
      expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied'); // a change: what a joiner gets may differ
      expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
      expect(encodes).toHaveBeenCalled(); // checked again
      expect(s.divergence()).toHaveLength(2);
    } finally {
      encodes.mockRestore();
    }
  });

  it('the join check is charged to the joiner, and a joiner in collab CPU debt waits (1013) before any reload', () => {
    let cpu = 0;
    const s = harness({ cpuNow: () => cpu, now: () => 4_000_000_000_000 }); // a still clock: no refill
    const real = Y.encodeStateAsUpdate;
    const encodes = jest.spyOn(Y, 'encodeStateAsUpdate').mockImplementation((...args) => {
      cpu += USER_COLLAB_CPU_BURST_MS + 1; // each encode of the check "costs" more than a whole burst
      return real(...args);
    });
    try {
      expect(s.join(s.conn('reader', true))).toBe('applied'); // stable, so answered: but the check was paid for
      expect(s.guard.cpuBalance('reader')).toBeLessThan(0);
      expect(s.guard.cpuBalance('reader-2')).toBe(USER_COLLAB_CPU_BURST_MS); // nobody else paid
      const root = s.live.getXmlFragment('default');
      root.insert(root.length, [new Y.XmlElement('paragraph')]); // a change: the next join must check again
      encodes.mockClear();
      expect(s.join(s.conn('reader', true))).toBe(TRY_LATER); // in debt: waits
      expect(s.limits()).toContain('user_collab_cpu');
      expect(encodes).not.toHaveBeenCalled(); // refused before the reload
      expect(s.join(s.conn('reader-2', true))).toBe('applied'); // control: another user's budget pays for its own check
    } finally {
      encodes.mockRestore();
    }
  });

  it('a join that rebuilds a dirty shadow is answered by that rebuild\'s reload (nothing in flight): no second reload', async () => {
    const s = harness();
    expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied');
    await new Promise((r) => setImmediate(r)); // the flush: nothing in flight
    expect(s.send(s.conn('attacker'), refusedInShadow(s.live))).toBe(REFUSED('schema')); // the shadow is dirty
    const encodes = jest.spyOn(Y, 'encodeStateAsUpdate');
    try {
      expect(s.join(s.conn('reader', true))).toBe('applied');
      expect(encodes).toHaveBeenCalledTimes(1); // the rebuild's encode of live, and no reload of the new shadow
    } finally {
      encodes.mockRestore();
    }
    expect(strictOrderDiff(s.guard.shadowOf(s.live)!, s.live)).toBeNull();
  });

  it('the probe compares its reload with live: an unstable page is logged and heals; a stable one advances the checkpoint', async () => {
    const { doc: base, pA } = listPage();
    const s = harness({ base });
    const turn = () => new Promise((r) => setImmediate(r)); // a probe runs on its own macrotask: every frame applied
    for (let i = 0; i < 3; i++) expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied');
    await turn();
    expect(replicaLogOf(s.live)!.entries).toBe(3);
    expect(s.guard.probeNow(s.live)).toBe(true);
    expect(replicaLogOf(s.live)!.entries).toBe(0);
    expect(s.send(s.conn('attacker'), f1(pA))).toBe('applied');
    await turn();
    expect(s.guard.probeNow(s.live)).toBe(true);
    expect(s.divergence()).toEqual([expect.objectContaining({ where: 'probe', outcome: 'unstable', suspects: ['attacker'] })]);
    expect(compactionRequest(s.live)).toMatchObject({ reason: 'order_divergence' });
    expect(replicaLogOf(s.live)!.entries).toBe(1); // not advanced past an unstable state
  });
});

describe('#840 strikes: once per user per instability episode', () => {
  it('repeated joins in one episode strike each suspect once (the log lines still name them); a second episode strikes again', () => {
    let t = 3_000_000_000_000;
    const logs: string[] = [];
    const limitLogs: string[] = [];
    const guard = new CollabUpdateGuard({
      mode: 'enforce',
      deadlines: GENEROUS_DEADLINES,
      logger: { warn: (m: string) => logs.push(m) },
      limitLog: new SocketLimitLog({ warn: (m: string) => limitLogs.push(m) }),
      now: () => t,
      schedule: () => ({ cancel: () => undefined }),
    });
    const name = 'page.00000000-0000-4000-8000-000000000841';
    const { doc: base, pA } = listPage();
    const s = harness({ base, guard, name });
    const lines = () => logs.filter((l) => l.startsWith('COLLAB_ORDER_DIVERGENCE ')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
    // episode 1: the page is unstable and cannot heal yet (the compaction cannot start), so joins keep finding it
    expect(s.send(s.conn('attacker'), f1(pA))).toBe('applied');
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    for (let i = 0; i < 4; i++) {
      t += 1_000;
      // the same user a suspect again within the episode (an honest user can be, by an induced local-order difference)
      expect(s.send(s.conn('attacker'), f1(pA, A + 10 + i))).toBe('applied');
      expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    }
    expect(lines().filter((l) => l.where === 'join')).toHaveLength(5);
    expect(lines().every((l) => l.suspects.includes('attacker'))).toBe(true);
    expect(s.send(s.conn('attacker'), honestEdit(s.live))).toBe('applied'); // one strike: not held
    expect(limitLogs.some((l) => l.includes('"limit":"order_strikes"'))).toBe(false);
    // episode 2: a heal (a new document for the page), destabilized again: the second strike holds the author
    const healed = prosemirrorJSONToYDoc(serverSchema(), contentOf(s.live), 'default');
    const s2 = harness({ bytes: Y.encodeStateAsUpdate(healed), attach: true, guard, name });
    const li = listItemOf(s2.live);
    expect(s2.send(s2.conn('attacker'), f1(idOf(li.get(0) as Y.XmlElement), A + 1))).toBe('applied');
    expect(s2.join(s2.conn('reader', true))).toBe(TRY_LATER);
    expect(s2.send(s2.conn('attacker'), honestEdit(s2.live))).toBe(TRY_LATER);
    expect(limitLogs.some((l) => l.includes('"limit":"order_strikes"'))).toBe(true);
  });
});

describe('#840 strikes: padding past the walk cap does not buy a way out of blame (security review F1)', () => {
  /** F1 with its deleted run under a second client id of the same sender, so no walk meets "its own earlier item". */
  function f1split(pA: RawId, a = A, b = A + 1): Uint8Array {
    return rawUpdate([
      { client: b, clock: 0, structs: [{ origin: pA, right: null, content: new Y.ContentDeleted(6) }] as RawStruct[] },
      {
        client: a,
        clock: 0,
        structs: [
          { origin: [b, 5], right: [b, 3], content: el('bulletList') },
          { origin: null, right: null, parent: [a, 0], content: el('listItem') },
          { origin: null, right: null, parent: [a, 1], content: el('paragraph') },
          { origin: [b, 4], right: [b, 5], content: el('paragraph') },
        ] as RawStruct[],
      },
    ]);
  }
  /** listPage with `n` paragraphs before pA in its listItem (by another client), visible or deleted (tombstones). */
  function paddedPage(n: number, tombstones: boolean) {
    const { doc, pA } = listPage();
    const other = new Y.Doc();
    other.clientID = 5000;
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    const li = listItemOf(other);
    // one at a time at the front: each its own struct (reverse clock order never merges, not even once deleted)
    other.transact(() => {
      for (let i = 0; i < n; i++) li.insert(0, [new Y.XmlElement('paragraph')]);
    });
    if (tombstones) other.transact(() => li.delete(0, n));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
    return { doc, pA };
  }
  const caps = { children: 1_000_000, structs: 1_000_000 };

  it('control: unpadded, the split frame contradicts its origins: the sender is a suspect', () => {
    const { doc: base, pA } = paddedPage(0, false);
    const s = harness({ base, caps });
    expect(s.send(s.conn('attacker'), f1split(pA))).toBe('applied');
    expect(s.guard.suspectsOf(s.live)).toEqual(['attacker']);
  });

  for (const tombstones of [false, true]) {
    it(`padded by 1,100 ${tombstones ? 'deleted' : 'visible'} paragraphs: no verdict, so with no suspect the instability strikes that sender`, () => {
      const { doc: base, pA } = paddedPage(1_100, tombstones);
      const s = harness({ base, caps });
      expect(s.join(s.conn('reader', true))).toBe('applied'); // stable before
      expect(s.send(s.conn('honest'), honestEdit(s.live))).toBe('applied'); // a conclusive walk: never unclear
      expect(s.send(s.conn('attacker'), f1split(pA))).toBe('applied');
      expect(s.guard.suspectsOf(s.live)).toEqual([]); // the walk ran out before any verdict (tombstones count as items)
      expect(s.join(s.conn('reader-2', true))).toBe(TRY_LATER);
      expect(s.divergence()).toEqual([expect.objectContaining({ where: 'join', outcome: 'unstable', suspects: ['attacker'] })]);
    }, HEAVY_TEST_MS);
  }

  it('an unclear sender stands in only when nobody is a suspect: a conclusive suspect is struck alone', () => {
    const { doc: base, pA } = paddedPage(1_100, false);
    const s = harness({ base, caps });
    expect(s.send(s.conn('padder'), f1split(pA, A + 10, A + 11))).toBe('applied');
    expect(s.guard.suspectsOf(s.live)).toEqual([]); // unclear
    const q = s.live.getXmlFragment('default').get(1) as Y.XmlElement; // the root's second paragraph
    expect(s.send(s.conn('attacker'), f1(idOf(q)))).toBe('applied');
    expect(s.guard.suspectsOf(s.live)).toEqual(['attacker']);
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    expect(s.divergence()).toEqual([expect.objectContaining({ where: 'join', suspects: ['attacker'] })]);
  }, HEAVY_TEST_MS);
});

/**
 * #851: an honest editor's large paste spends its frame's blame walk budget (each pasted item walks past the rest of the
 * paste to its rightOrigin), so its sender is `unclear`, and on a legacy unstable row (nobody to suspect) the unclear
 * users stand in: the bounded false positive. One strike per episode, so the honest editor is never held.
 */
describe('#851 strikes: an honest large paste on a legacy unstable row', () => {
  it('the paster is unclear and struck once for the row\'s instability, never held; a concurrent co-editor is not struck', () => {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const p = new Y.XmlElement('paragraph');
    const tx = new Y.XmlText();
    doc.transact(() => {
      doc.getXmlFragment('default').insert(0, [p]);
      p.insert(0, [tx]);
      tx.insert(0, 'abcdef');
    });
    const first = (tx as any)._start.id.clock as number;
    Y.applyUpdate(doc, rawUpdate([{ client: 2, clock: 0, structs: [{ origin: [1, first + 5], right: [1, first + 3], content: new Y.ContentString('X') }] }]));
    expect(isReloadStable(doc).stable).toBe(false); // precondition: a legacy unstable row
    const limitLogs: string[] = [];
    const logs: string[] = [];
    const guard = new CollabUpdateGuard({
      mode: 'enforce',
      deadlines: GENEROUS_DEADLINES,
      logger: { warn: (m: string) => logs.push(m) },
      limitLog: new SocketLimitLog({ warn: (m: string) => limitLogs.push(m) }),
      schedule: () => ({ cancel: () => undefined }),
    });
    const s = harness({ bytes: Y.encodeStateAsUpdate(doc), attach: true, guard });
    const typeFirst = (live: Y.Doc, c = 'x') => new RemoteClient(live).edit(live, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, c));
    const coEditor = new RemoteClient(s.live); // it never sees the paste
    const paste = () =>
      new RemoteClient(s.live).edit(s.live, (f) => {
        const ps = Array.from({ length: 400 }, (_, i) => {
          const para = new Y.XmlElement('paragraph');
          para.insert(0, [new Y.XmlText(`pasted ${i}`)]);
          return para;
        });
        f.insert(1, ps);
      });
    expect(s.send(s.conn('paster'), paste())).toBe('applied');
    expect(s.send(s.conn('co-editor'), coEditor.edit(s.live, (f) => f.insert(1, [new Y.XmlElement('paragraph')])))).toBe('applied');
    expect({ suspects: s.guard.suspectsOf(s.live), unclear: s.guard.unclearOf(s.live) }).toEqual({ suspects: [], unclear: ['paster'] });
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    const divergence = () => logs.filter((l) => l.startsWith('COLLAB_ORDER_DIVERGENCE ')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
    expect(divergence()).toEqual([expect.objectContaining({ where: 'join', outcome: 'unstable', suspects: ['paster'] })]); // the stand-in
    expect(s.send(s.conn('paster'), typeFirst(s.live))).toBe('applied'); // one strike: not held
    // the page cannot heal yet: the paster pastes again (unclear again), joins find the page unstable in the same
    // episode and name the paster, but strike it no second time (two would hold it)
    for (let i = 0; i < 2; i++) {
      expect(s.send(s.conn('paster'), paste())).toBe('applied');
      expect(s.guard.unclearOf(s.live)).toEqual(['paster']);
      expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    }
    expect(divergence().map((l) => l.suspects)).toEqual([['paster'], ['paster'], ['paster']]);
    expect(s.send(s.conn('paster'), typeFirst(s.live, 'y'))).toBe('applied');
    expect(s.send(s.conn('co-editor'), typeFirst(s.live, 'z'))).toBe('applied');
    expect(limitLogs.some((l) => l.includes('"limit":"order_strikes"'))).toBe(false);
  });
});

describe('#840 strikes: a stable verdict ends the episode', () => {
  it('unstable, then stable again on the same document (the crafted run deleted), then unstable: a new episode, a second strike', () => {
    const limitLogs: string[] = [];
    const guard = new CollabUpdateGuard({
      mode: 'enforce',
      deadlines: GENEROUS_DEADLINES,
      logger: { warn: () => undefined },
      limitLog: new SocketLimitLog({ warn: (m: string) => limitLogs.push(m) }),
      schedule: () => ({ cancel: () => undefined }),
    });
    const { doc: base, pA } = listPage();
    const s = harness({ base, guard, name: 'page.00000000-0000-4000-8000-000000000842' });
    expect(s.send(s.conn('attacker'), f1(pA))).toBe('applied');
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER); // episode 1: struck once
    // an editor deletes the bullet list holding the crafted run: the page reloads into itself again
    expect(s.send(s.conn('editor'), new RemoteClient(s.live).edit(s.live, (f) => f.delete(0, 1)))).toBe('applied');
    expect(isReloadStable(s.live).stable).toBe(true);
    expect(s.join(s.conn('reader', true))).toBe('applied'); // stable: the episode is over
    const q = s.live.getXmlFragment('default').get(0) as Y.XmlElement;
    expect(s.send(s.conn('attacker'), f1(idOf(q), A + 1))).toBe('applied');
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER); // episode 2: the second strike
    expect(s.send(s.conn('attacker'), new RemoteClient(s.live).edit(s.live, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'a')))).toBe(TRY_LATER);
    expect(limitLogs.some((l) => l.includes('"limit":"order_strikes"'))).toBe(true);
  });
});

describe('#840 strikes: they expire after the strike window', () => {
  it('two episodes more than ORDER_STRIKE_WINDOW_MS apart never hold the author (control: within the window they do)', () => {
    for (const gap of [ORDER_STRIKE_WINDOW_MS + 1, 60_000]) {
      let t = 5_000_000_000_000;
      const limitLogs: string[] = [];
      const guard = new CollabUpdateGuard({
        mode: 'enforce',
        deadlines: GENEROUS_DEADLINES,
        logger: { warn: () => undefined },
        limitLog: new SocketLimitLog({ warn: (m: string) => limitLogs.push(m) }),
        now: () => t,
        schedule: () => ({ cancel: () => undefined }),
      });
      const { doc: base, pA } = listPage();
      const s = harness({ base, guard, name: `page.00000000-0000-4000-8000-0000000008${gap > 60_000 ? '43' : '44'}` });
      expect(s.send(s.conn('attacker'), f1(pA))).toBe('applied');
      expect(s.join(s.conn('reader', true))).toBe(TRY_LATER); // episode 1: the first strike
      expect(s.send(s.conn('editor'), new RemoteClient(s.live).edit(s.live, (f) => f.delete(0, 1)))).toBe('applied');
      expect(s.join(s.conn('reader', true))).toBe('applied'); // stable: the episode ends
      t += gap;
      const q = s.live.getXmlFragment('default').get(0) as Y.XmlElement;
      expect(s.send(s.conn('attacker'), f1(idOf(q), A + 1))).toBe('applied');
      expect(s.join(s.conn('reader', true))).toBe(TRY_LATER); // episode 2: a strike
      const held = limitLogs.some((l) => l.includes('"limit":"order_strikes"')) || s.send(s.conn('attacker'), new RemoteClient(s.live).edit(s.live, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'a'))) === TRY_LATER;
      expect(held).toBe(gap === 60_000);
    }
  });
});

describe('#840 T6: destabilize-and-join, repeated', () => {
  it('heals are bounded by the per-page interval; after two strikes only the crafted author waits (1013); an honest co-editor keeps writing', async () => {
    let t = 2_000_000_000_000;
    const restore = setCompactionClockForTests({ now: () => t, uptimeMs: () => COMPACTION_ARM_DELAY_MS + 1 });
    try {
      const logs: string[] = [];
      const limitLogs: string[] = [];
      const guard = new CollabUpdateGuard({
        mode: 'enforce',
        deadlines: GENEROUS_DEADLINES,
        logger: { warn: (m: string) => logs.push(m) },
        limitLog: new SocketLimitLog({ warn: (m: string) => limitLogs.push(m) }),
        now: () => t,
        schedule: () => ({ cancel: () => undefined }),
      });
      const name = 'page.00000000-0000-4000-8000-000000000840';
      const pageId = name.slice('page.'.length);
      const drains = () => logs.filter((l) => l.startsWith('COLLAB_PAGE_COMPACTION') && l.includes('"drain":true')).length;
      // round 1: the page heals (a drain), as a compaction from live would: a new document, a new lineage
      const { doc: base1, pA: pA1 } = listPage();
      const r1 = harness({ base: base1, guard, name });
      expect(r1.send(r1.conn('editor'), honestEdit(r1.live))).toBe('applied');
      expect(r1.send(r1.conn('attacker'), f1(pA1))).toBe('applied');
      expect(r1.join(r1.conn('reader', true))).toBe(TRY_LATER);
      expect(isDraining(r1.live)).toBe(true);
      expect(drains()).toBe(1);
      registerInflight(pageId, Promise.resolve(), t); // the compaction ran (#827's per-page interval starts)
      await new Promise((r) => setImmediate(r));
      t += 60_000;
      const healed = prosemirrorJSONToYDoc(serverSchema(), contentOf(r1.live), 'default');
      // round 2: destabilized again within the interval
      const r2 = harness({ bytes: Y.encodeStateAsUpdate(healed), attach: true, guard, name });
      expect(isReloadStable(r2.live).stable).toBe(true);
      const li = listItemOf(r2.live);
      expect(r2.send(r2.conn('editor'), honestEdit(r2.live))).toBe('applied');
      expect(r2.send(r2.conn('attacker'), f1(idOf(li.get(0) as Y.XmlElement), A + 1))).toBe('applied'); // one strike so far
      t += 60_000;
      expect(r2.join(r2.conn('reader', true))).toBe(TRY_LATER); // the second strike
      expect(isDraining(r2.live)).toBe(false); // no second heal within the interval: nothing drains
      expect(drains()).toBe(1);
      expect(compactionRequest(r2.live)).toMatchObject({ reason: 'order_divergence', drain: false }); // at the next unload
      // the crafted author's writer frames wait; the honest co-editor's apply, round after round
      for (let i = 0; i < 5; i++) {
        t += 1_000;
        expect(r2.send(r2.conn('attacker'), honestEdit(r2.live, 'a'))).toBe(TRY_LATER);
        expect(r2.send(r2.conn('editor'), honestEdit(r2.live, 'e'))).toBe('applied');
        expect(r2.join(r2.conn('reader', true))).toBe(TRY_LATER); // still unstable until it heals: joiners wait
      }
      expect(limitLogs.filter((l) => l.includes('"limit":"order_strikes"')).length).toBe(5);
      expect(r2.guard.suspectsOf(r2.live)).toEqual([]);
      expect(renderLikeABrowser(r2.live)).toMatchObject({ deleted: false, threw: false });
      // the hold lapses
      t += ORDER_HOLD_MS;
      expect(r2.send(r2.conn('attacker'), honestEdit(r2.live, 'a'))).toBe('applied');
      // and once the interval ended, the next instability drains again
      t += COMPACTION_MIN_INTERVAL_MS;
      expect(r2.join(r2.conn('reader', true))).toBe(TRY_LATER);
      expect(drains()).toBe(2);
    } finally {
      restore();
    }
  });
});

describe('#840 part 4: live\'s own apply is charged, and live far slower than the shadow re-verifies it', () => {
  /** The guard's server dirtier (update-guard.ts SERVER): a rebuild charged to no one. */
  const SERVER = '\u0000server';
  const at = (lo: number, hi = lo): WorkBounds => ({ lo, hi });
  /**
   * Charges on a fake CPU clock (shadow 10 ms, live `liveCost`, a rebuild 77 ms) and work bounds from a fake work clock:
   * per frame, the shadow's window, then live's.
   */
  function liveCostHarness() {
    let cpu = 0;
    const windows: WorkBounds[] = [];
    const workClock: WorkClock = () => {
      const bounds = windows.shift();
      if (!bounds) throw new Error('no work bounds queued');
      return { close: () => bounds };
    };
    const s = harness({ now: () => 1_000_000, cpuNow: () => cpu, workClock });
    const real = Y.applyUpdate;
    const h = {
      s,
      liveCost: 30,
      windows,
      during: null as (() => void) | null,
      spent: (user: string) => USER_COLLAB_CPU_BURST_MS - s.guard.cpuBalance(user),
    };
    const spy = jest.spyOn(Y, 'applyUpdate').mockImplementation((doc: Y.Doc, update: Uint8Array, origin?: unknown) => {
      if (typeof origin === 'symbol' && origin.description === 'ccc-collab-inspect') cpu += 10;
      if (doc === s.live && (origin as { source?: unknown } | undefined)?.source === 'connection') {
        return Y.transact(doc, () => {
          cpu += h.liveCost;
          real(doc, update, origin);
          h.during?.();
        }, origin, false);
      }
      return real(doc, update, origin);
    });
    const guard = s.guard as unknown as { ensureShadow: (doc: { dirty: boolean }) => unknown };
    const ensure = guard.ensureShadow.bind(s.guard);
    const rebuilds = jest.spyOn(guard, 'ensureShadow').mockImplementation((doc) => {
      if (doc.dirty) cpu += 77;
      return ensure(doc);
    });
    /** One frame of `user`, with the shadow's and live's work bounds. */
    const send = (user: string, shadow: WorkBounds, live: WorkBounds) => {
      windows.push(shadow, live);
      const out = s.send(s.conn(user), honestEdit(s.live));
      expect(windows).toEqual([]); // anti-vacuity: both windows opened, in order
      return out;
    };
    const restore = () => {
      rebuilds.mockRestore();
      spy.mockRestore();
    };
    /** The guard's state for live (its dirty flag and dirtier). */
    const state = () => (s.guard as unknown as { docs: WeakMap<Y.Doc, { dirty: boolean; dirtiedBy: string | null }> }).docs.get(s.live)!;
    return { ...h, send, restore, state, set: (ms: number) => (h.liveCost = ms), onLive: (fn: () => void) => (h.during = fn) };
  }

  it('the shadow apply once and live\'s apply once; live\'s least work past 4x the shadow\'s most + 50 ms: logged live_cost and rebuilt, charged to the sender', () => {
    const h = liveCostHarness();
    try {
      expect(h.send('a', at(10), at(30))).toBe('applied'); // builds the shadow (charged), then 10 + 30
      const first = h.spent('a');
      expect(h.send('a', at(10), at(30))).toBe('applied');
      expect(h.spent('a') - first).toBe(40);
      h.set(500);
      expect(h.send('a', at(10), at(91))).toBe('applied'); // 91 > 4 x 10 + 50
      expect(h.spent('a') - first).toBe(40 + 510);
      expect(h.s.divergence()).toEqual([expect.objectContaining({ where: 'rebuild', outcome: 'live_cost', ms: 91, suspects: ['a'] })]);
      expect(h.s.guard.shadowDirtiedBy(h.s.live)).toBe('a');
      h.set(1);
      const shadowBefore = h.s.guard.shadowOf(h.s.live);
      const [a, b] = [h.spent('a'), h.spent('b')];
      expect(h.send('b', at(10), at(1))).toBe('applied');
      expect(h.s.guard.shadowOf(h.s.live)).not.toBe(shadowBefore); // rebuilt (and verified) before it was used again
      expect([h.spent('a') - a, h.spent('b') - b]).toEqual([77, 11]); // the rebuild is a's
    } finally {
      h.restore();
    }
  });

  it('live\'s most work past 4x the shadow\'s least + 50 ms, its least not past 4x the shadow\'s most + 50: re-verified silently, charged to no one', () => {
    const h = liveCostHarness();
    try {
      expect(h.send('a', at(10), at(30))).toBe('applied');
      const first = h.spent('a');
      h.set(500);
      // a GC pause or a wait may hold most of each window: live [90, 500], shadow [10, 200] (90 <= 850; 500 > 90)
      expect(h.send('a', at(10, 200), at(90, 500))).toBe('applied');
      expect(h.spent('a') - first).toBe(510); // live's apply is charged as ever
      expect(h.s.divergence()).toEqual([]);
      expect(h.s.logs).toEqual([]);
      expect(h.s.guard.shadowDirtiedBy(h.s.live)).toBe(SERVER);
      h.set(1);
      const shadowBefore = h.s.guard.shadowOf(h.s.live);
      const [a, b] = [h.spent('a'), h.spent('b')];
      expect(h.send('b', at(10), at(1))).toBe('applied');
      expect(h.s.guard.shadowOf(h.s.live)).not.toBe(shadowBefore); // rebuilt (and verified) before it was used again
      expect(h.s.guard.suspectsOf(h.s.live)).toEqual([]);
      expect([h.spent('a') - a, h.spent('b') - b]).toEqual([0, 11]); // the rebuild is no one's
    } finally {
      h.restore();
    }
  });

  it('a shadow someone dirtied during live\'s apply keeps its dirtier when the verdict only re-verifies', () => {
    const h = liveCostHarness();
    try {
      expect(h.send('a', at(10), at(30))).toBe('applied');
      h.onLive(() => Object.assign(h.state(), { dirty: true, dirtiedBy: 'a' }));
      expect(h.send('a', at(10, 200), at(90, 500))).toBe('applied'); // a re-verify verdict
      expect(h.s.guard.shadowDirtiedBy(h.s.live)).toBe('a'); // a's rebuild stays a's, never moved to the server
    } finally {
      h.restore();
    }
  });

  it('live\'s timing failing to start: never blamed, always re-verified, its apply uncharged', () => {
    const h = liveCostHarness();
    try {
      expect(h.send('a', at(10), at(30))).toBe('applied');
      const first = h.spent('a');
      h.windows.push(at(10)); // the shadow's window only: live's work clock throws
      expect(h.s.send(h.s.conn('a'), honestEdit(h.s.live))).toBe('applied');
      expect(h.windows).toEqual([]);
      expect(h.spent('a') - first).toBe(10); // the shadow's apply only
      expect(h.s.divergence()).toEqual([]);
      expect(h.s.guard.shadowDirtiedBy(h.s.live)).toBe(SERVER);
    } finally {
      h.restore();
    }
  });

  it('a GC pause inside live\'s window is no one\'s work: neither blamed nor re-verified; a bound reached, not passed, decides nothing', () => {
    const h = liveCostHarness();
    try {
      expect(h.send('a', at(10), at(30))).toBe('applied');
      const first = h.spent('a');
      h.set(500); // the CPU clock saw 500 ms, a 470 ms pause among them
      expect(h.send('a', at(10), at(30))).toBe('applied');
      expect(h.spent('a') - first).toBe(510); // charged as ever (the charge clock is unchanged)
      expect(h.s.guard.shadowDirtiedBy(h.s.live)).toBeNull();
      h.set(30);
      expect(h.send('a', at(10), at(90))).toBe('applied'); // 90 = 4 x 10 + 50: not past it
      expect(h.s.guard.shadowDirtiedBy(h.s.live)).toBeNull();
      expect(h.send('a', at(10, 200), at(850))).toBe('applied'); // 850 = 4 x 200 + 50: not blamed; 850 > 4 x 10 + 50
      expect(h.s.divergence()).toEqual([]);
      expect(h.s.guard.shadowDirtiedBy(h.s.live)).toBe(SERVER); // only re-verified
    } finally {
      h.restore();
    }
  });
});

/**
 * #840 with #827 (the merge): #827 drains only what an unload can compact (`unloadCanCompact`: covered row bytes, and no
 * build of them failed for good), caps live structs at COMPACT_MAX_LIVE_STRUCTS (past it a structure cap is page-full,
 * never a drain) and spaces compactions across the process. An order heal is a compaction too, and while it waits every
 * joiner gets 1013: none of these may leave an unstable page with no heal at all.
 */
describe('#840 with #827: an order-diverged page always has a heal ahead of it', () => {
  let t = 3_000_000_000_000;
  let restore: () => void;
  beforeEach(() => {
    restore = setCompactionClockForTests({ now: () => t, uptimeMs: () => COMPACTION_ARM_DELAY_MS + 1 });
  });
  afterEach(() => {
    restore();
    resetBuildFailuresForTests();
    resetCompactionGapForTests();
  });

  /** A legacy (pre-#840) row whose reload reorders a paragraph: nobody to strike, the join must wait for a heal. */
  function legacyUnstableRow(): Uint8Array {
    const doc = new Y.Doc();
    doc.clientID = 1;
    const p = new Y.XmlElement('paragraph');
    const tx = new Y.XmlText();
    doc.transact(() => {
      doc.getXmlFragment('default').insert(0, [p]);
      p.insert(0, [tx]);
      tx.insert(0, 'abcdef');
    });
    const first = (tx as any)._start.id.clock as number;
    Y.applyUpdate(doc, rawUpdate([{ client: 2, clock: 0, structs: [{ origin: [1, first + 5], right: [1, first + 3], content: new Y.ContentString('X') }] }]));
    expect(isReloadStable(doc).stable).toBe(false); // precondition
    return Y.encodeStateAsUpdate(doc);
  }
  const pageIdOf = (live: { name: string }) => live.name.slice('page.'.length);

  it('past COMPACT_MAX_LIVE_STRUCTS: growth is page-full (no structure drain), yet the order heal drains (its goal is order, not size)', () => {
    const s = harness({ bytes: legacyUnstableRow(), attach: true, caps: { compactLive: 3 } });
    // non-vacuity: the page is past the live-struct cap, where compaction never helps a structure cap
    expect(s.send(s.conn('editor'), new RemoteClient(s.live).edit(s.live, (f) => ((f.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'g')))).toBe(REFUSED('page-full'));
    expect(isDraining(s.live)).toBe(false);
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    expect(compactionRequest(s.live)).toMatchObject({ drain: true });
    expect(isDraining(s.live)).toBe(true);
  });

  it('a build of the row bytes that failed for good does not stop the order heal: it drains (control: any other drain is refused)', () => {
    const s = harness({ bytes: legacyUnstableRow(), attach: true });
    const pageId = pageIdOf(s.live);
    noteBuildFailed(pageId, coveredRowDigest(s.live)!, false); // a deterministic failure: refused for these bytes
    expect(buildRefused(pageId, coveredRowDigest(s.live)!)).toBe(true);
    expect(unloadCanCompact(s.live, pageId)).toBe(false); // control: a structure, step or deadline drain is refused
    expect(unloadCanCompact(s.live, pageId, 'order_divergence')).toBe(true);
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    expect(isDraining(s.live)).toBe(true);
    // the unload then honours the same request (compaction.spec.ts runs it); a second joiner meanwhile waits (1013)
    const c = s.conn('reader2', true);
    expect(() => s.guard.check({ connection: c, document: s.live, update: step1Frame(new Y.Doc()), context: c.context })).toThrow(
      expect.objectContaining({ code: COLLAB_TRY_LATER_CODE }),
    );
  });

  it('a heal the process-wide gap holds back drains at the first join after the gap', async () => {
    let finish: () => void = () => undefined;
    registerInflight('00000000-0000-4000-8000-0000000c0de1', new Promise<void>((r) => (finish = r)), t); // another page's
    t += 10_000; // it took 10 s: no compaction may start for 2 x 10 s after it ended
    finish();
    await new Promise((r) => setImmediate(r));
    const s = harness({ bytes: legacyUnstableRow(), attach: true });
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    expect(compactionRequest(s.live)).toMatchObject({ reason: 'order_divergence', drain: false }); // held back, requested
    t += 20_001;
    expect(s.join(s.conn('reader2', true))).toBe(TRY_LATER);
    expect(isDraining(s.live)).toBe(true);
  });
});

/**
 * #847 G1-G4 (ADR 0036): a keyed item the stored page already holds, holding several values (written before #847's
 * per-struct `keyed-split`), split by a frame (a delete of its tail, or an origin inside it), leaves a live keyed piece
 * that is not its key's head; the next parent delete, an honest one, then wedges live's cleanup for good. The split
 * itself is refused (`keyedSplitProduct`), in every mode, and so is a frame Yjs itself cannot apply; a wedged live
 * document is frozen (1013) and heals, with nobody struck.
 */
describe('#847 keyed splits of stored items, the crash-class refusals in report mode, and the live wedge', () => {
  const K = 9; // the stored multi-value keyed item's client id
  const VALUES = ['left', 'center', 'right'];
  let t = 4_000_000_000_000;
  let restore: () => void;
  beforeEach(() => {
    restore = setCompactionClockForTests({ now: () => t, uptimeMs: () => COMPACTION_ARM_DELAY_MS + 1 });
    t += COMPACTION_MIN_INTERVAL_MS * 10;
  });
  afterEach(() => {
    restore();
    resetBuildFailuresForTests();
    resetCompactionGapForTests();
  });

  /** listPage plus, on its second root paragraph `q`, one keyed item K:0..2 holding three `textAlign` values. */
  function storedHead() {
    const { doc } = listPage();
    const q = doc.getXmlFragment('default').get(1) as Y.XmlElement;
    Y.applyUpdate(doc, rawUpdate([{ client: K, clock: 0, structs: [{ origin: null, right: null, parent: idOf(q), sub: 'textAlign', content: new Y.ContentAny(VALUES) }] }]));
    const item = q._map.get('textAlign')!;
    expect([item.length, item.deleted, item.right]).toEqual([3, false, null]); // the stored multi-value head
    return Y.encodeStateAsUpdate(doc);
  }
  /** Loaded as the server loads a stored row (not through the guard), then a guard over it. */
  const stored = (guard?: CollabUpdateGuard) => harness({ bytes: storedHead(), guard });
  const reportGuard = (logs: string[]) =>
    new CollabUpdateGuard({
      mode: 'report',
      deadlines: GENEROUS_DEADLINES,
      logger: { warn: (m: string) => logs.push(m) },
      limitLog: new SocketLimitLog({ warn: () => undefined }),
      schedule: () => ({ cancel: () => undefined }),
    });
  const qOf = (doc: Y.Doc) => doc.getXmlFragment('default').get(1) as Y.XmlElement;
  const del = (clock: number, len: number) => rawUpdate([], [{ client: K, ranges: [[clock, len]] }]);
  /** A new `textAlign` value whose origin is INSIDE the stored item (K:1), from `client`. */
  const midOrigin = (client: number) => rawUpdate([{ client, clock: 0, structs: [{ origin: [K, 1], right: null, content: new Y.ContentAny(['center']) }] }]);
  /** An honest new paragraph at the top of the page. */
  const honestInsert = (live: Y.Doc) => new RemoteClient(live).edit(live, (f) => f.insert(0, [new Y.XmlElement('paragraph')]));
  /**
   * An honest delete of `q` itself (the parent of the keyed item), as a browser sends it: its transaction's update, from
   * a replica loaded from live's encoding (where a stranded piece is already deleted, so its delete set never names it).
   * Not `RemoteClient.edit`: a full-state diff carries the replica's whole delete set, the stranded piece included.
   */
  const deleteQ = (live: Y.Doc) => {
    const peer = new RemoteClient(live);
    let update: Uint8Array | null = null;
    peer.doc.on('update', (u: Uint8Array) => (update = u));
    peer.fragment.delete(1, 1);
    return update!;
  };
  const wedge = (doc: Y.Doc) => {
    try {
      doc.getXmlFragment('default').delete(1, 1);
    } catch {
      // Yjs's cleanup threw (M2): the document is wedged
    }
    return liveWedged(doc);
  };
  /** Live with a stranded piece, made server-locally (mirrored into the shadow, never inspected): K:0..1 live, K:2 deleted. */
  const strandLive = (live: Y.Doc) => {
    Y.applyUpdate(live, del(2, 1));
    const piece = Y.getItem(live.store, Y.createID(K, 0)) as Y.Item;
    expect([piece.length, piece.deleted, piece.right !== null]).toEqual([2, false, true]); // precondition: stranded
  };

  it('a delete-only split of the stored head is refused keyed-split (control without the rule: applied, then a parent delete wedges live)', () => {
    for (const [clock, len] of [[2, 1], [1, 1]] as const) {
      const s = stored();
      expect(s.send(s.conn('attacker'), del(clock, len))).toBe(REFUSED('keyed-split'));
      expect(s.send(s.conn('editor'), deleteQ(s.live))).toBe('applied'); // the page is unharmed: an honest delete passes
      expect(liveWedged(s.live)).toBe(false);
      // control: the same frame with the rule gone
      const c = stored();
      const spy = jest.spyOn(parentConsistency, 'keyedSplitProduct').mockReturnValue(null);
      try {
        expect(c.send(c.conn('attacker'), del(clock, len))).toBe('applied');
      } finally {
        spy.mockRestore();
      }
      expect(wedge(c.live)).toBe(true);
    }
  });

  it('a split by an origin inside the stored head is refused keyed-split, for a sender id above and below the item\'s', () => {
    for (const client of [3, 4000]) {
      expect(client < K).toBe(client === 3); // both orders of Yjs's conflict resolution
      const s = stored();
      expect(s.send(s.conn('attacker'), midOrigin(client))).toBe(REFUSED('keyed-split'));
      const c = stored();
      const spy = jest.spyOn(parentConsistency, 'keyedSplitProduct').mockReturnValue(null);
      try {
        expect(c.send(c.conn('attacker'), midOrigin(client))).toBe('applied');
      } finally {
        spy.mockRestore();
      }
      expect(wedge(c.live)).toBe(true);
    }
  });

  it('precision: a delete of the whole item, or of its first value only (the rest stays the head), is applied and harmless', () => {
    for (const [clock, len, left] of [[0, 3, undefined], [0, 1, 'right']] as const) {
      const s = stored();
      expect(s.send(s.conn('editor'), del(clock, len))).toBe('applied');
      expect(qOf(s.live).getAttribute('textAlign')).toBe(left);
      expect(s.send(s.conn('editor'), deleteQ(s.live))).toBe('applied');
      expect(liveWedged(s.live)).toBe(false);
      expect(strictOrderDiff(reloadOf(s.live), s.live)).toBeNull();
    }
  });

  it('a legacy PENDING multi-value head, released by an honest frame: applied and logged keyed-split, never refused; it cannot wedge, and a split of it is still refused', () => {
    // A row stored before #847 whose pending structs hold a keyed item with two values (P:0..1, origin M:0, which the row
    // lacks). The frame that supplies M:0 is an editor's honest one; refusing it (4422) would detach that editor for good.
    const [M, P] = [7, 11];
    for (const mode of ['enforce', 'report'] as const) {
      const { doc } = listPage();
      const q = qOf(doc);
      Y.applyUpdate(doc, rawUpdate([{ client: P, clock: 0, structs: [{ origin: [M, 0], right: null, content: new Y.ContentAny(['left', 'center']) }] }]));
      expect(doc.store.pendingStructs).not.toBeNull(); // precondition: it is pending, and the row carries it
      const logs: string[] = [];
      const s = harness({ bytes: Y.encodeStateAsUpdate(doc), guard: mode === 'report' ? reportGuard(logs) : undefined });
      const lines = mode === 'report' ? logs : s.logs;
      const release = rawUpdate([{ client: M, clock: 0, structs: [{ origin: null, right: null, parent: idOf(q), sub: 'textAlign', content: new Y.ContentAny(['right']) }] }]);
      expect(s.send(s.conn('editor'), release)).toBe('applied');
      const head = qOf(s.live)._map.get('textAlign')!;
      expect([head.id.client, head.length, head.deleted, head.right]).toEqual([P, 2, false, null]); // anti-vacuity: the multi-value head is live
      const legacy = lines.filter((l) => l.startsWith('COLLAB_LEGACY_PENDING_INVALID ')).map((l) => JSON.parse(l.slice(l.indexOf('{'))).rule);
      expect(legacy).toEqual(['keyed-split']);
      // a split of the released head is refused, in every mode
      expect(s.send(s.conn('attacker'), rawUpdate([], [{ client: P, ranges: [[1, 1]] }]))).toBe(REFUSED('keyed-split'));
      // unsplit, an honest delete of its parent removes it whole: applied, and live is not wedged
      expect(s.send(s.conn('editor'), deleteQ(s.live))).toBe('applied');
      expect(liveWedged(s.live)).toBe(false);
      expect(strictOrderDiff(reloadOf(s.live), s.live)).toBeNull();
    }
  });

  it('M1 through the guard (patch C): the tail over a GC integrates as a GC, live reloads into itself; over a live item it is cross-list', () => {
    for (const deleted of [true, false]) {
      const base = new Y.Doc();
      base.clientID = 1;
      const [p, q, pt, qt] = [new Y.XmlElement('paragraph'), new Y.XmlElement('paragraph'), new Y.XmlText(), new Y.XmlText()];
      base.transact(() => {
        base.getXmlFragment('default').insert(0, [p, q]);
        p.insert(0, [pt]);
        q.insert(0, [qt]);
        pt.insert(0, 'P');
        qt.insert(0, 'Q');
      });
      // a fresh replica of the base page by `client`, writing `text` after the first character of paragraph `index`
      const write = (client: number, index: number, text: string) =>
        new RemoteClient(base, client).edit(base, (f) => ((f.get(index) as Y.XmlElement).get(0) as Y.XmlText).insert(1, text));
      const s = harness({ base });
      expect(s.send(s.conn('attacker'), write(7, 0, 'abc'))).toBe('applied');
      if (deleted) {
        expect(s.send(s.conn('editor'), new RemoteClient(s.live).edit(s.live, (f) => f.delete(0, 1)))).toBe('applied');
        expect(s.live.store.clients.get(7)!.every((x) => x instanceof Y.GC)).toBe(true); // precondition: a GC at K7:0..2
      }
      // Yjs integrates the higher id first: 900's insert, then 7's struct at offset 3 (over the GC, or after P's "abc")
      const frame = Y.mergeUpdates([write(7, 1, 'abcdef'), write(900, 1, 'zz')]);
      if (!deleted) {
        expect(s.send(s.conn('attacker'), frame)).toBe(REFUSED('cross-list'));
        continue;
      }
      expect(s.send(s.conn('attacker'), frame)).toBe('applied');
      expect(s.live.store.clients.get(7)!.map((x) => [x.constructor.name, x.id.clock, x.length])).toEqual([['GC', 0, 6]]);
      expect(((s.live.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText).toString()).toBe('Qzz');
      expect(liveWedged(s.live)).toBe(false);
      expect(strictOrderDiff(reloadOf(s.live), s.live)).toBeNull();
      expect(s.send(s.conn('editor'), honestInsert(s.live))).toBe('applied');
    }
  });

  it('report mode: keyed-split (new and split products) and a Yjs-stage internal are still refused; a guard bug is logged and applies', () => {
    const logs: string[] = [];
    // a new multi-value keyed item (the per-struct rule)
    const s = stored(reportGuard(logs));
    const k1 = rawUpdate([{ client: 77, clock: 0, structs: [{ origin: null, right: null, parent: idOf(qOf(s.live)), sub: 'textAlign', content: new Y.ContentAny(['left', 'center']) }] }]);
    expect(s.send(s.conn('attacker'), k1)).toBe(REFUSED('keyed-split'));
    // a split of the stored head (the split-product rule)
    expect(s.send(s.conn('attacker-2'), del(2, 1))).toBe(REFUSED('keyed-split'));
    expect(logs.filter((l) => l.includes('"rule":"keyed-split"') && l.includes('"mode":"report"'))).toHaveLength(2);
    // a Yjs throw: live stranded server-locally (mirrored into the shadow), then an honest parent delete wedges the shadow
    expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied'); // a shadow to mirror into
    strandLive(s.live);
    expect(s.send(s.conn('editor-2'), deleteQ(s.live))).toBe(REFUSED('internal'));
    expect(logs.some((l) => l.includes('"rule":"internal"') && l.includes('"stage":"yjs"') && l.includes('"mode":"report"'))).toBe(true);
    expect(liveWedged(s.live)).toBe(false); // never reached live
    // the guard's own inspection failing follows the mode: logged, and the frame applies
    const r = harness({ guard: reportGuard(logs) });
    const spy = jest.spyOn(parentConsistency, 'parentConsistencyViolation').mockImplementationOnce(() => {
      throw new Error('inspection bug');
    });
    try {
      expect(r.send(r.conn('editor'), honestEdit(r.live, 'bug'))).toBe('applied');
    } finally {
      spy.mockRestore();
    }
    expect(((r.live.getXmlFragment('default').get(1) as Y.XmlElement).get(0) as Y.XmlText).toString()).toMatch(/^bug/);
    expect(logs.filter((l) => l.includes('"rule":"internal"') && !l.includes('"stage"'))).toHaveLength(1);
  });

  it('report mode: a keyed split beats a report-only pre-pass violation in the same frame (refused keyed-split, never applied)', () => {
    const logs: string[] = [];
    const s = stored(reportGuard(logs));
    // K:2 then K:1: out of order (`delete-order`, a pre-pass rule, report-only here), and together they strand K:0
    const frame = rawUpdate([], [{ client: K, ranges: [[2, 1], [1, 1]] }]);
    expect(s.send(s.conn('attacker'), frame)).toBe(REFUSED('keyed-split'));
    expect(logs.some((l) => l.includes('"rule":"keyed-split"'))).toBe(true);
    expect((Y.getItem(s.live.store, Y.createID(K, 0)) as Y.Item).length).toBe(3); // live never split
  });

  it('control for the Yjs stage: in enforce mode the same honest parent delete is refused internal (yjs), and without the shadow live would wedge', () => {
    const s = stored();
    expect(s.send(s.conn('editor'), honestEdit(s.live))).toBe('applied');
    strandLive(s.live);
    expect(s.send(s.conn('editor-2'), deleteQ(s.live))).toBe(REFUSED('internal'));
    expect(s.logs.some((l) => l.includes('"rule":"internal"') && l.includes('"stage":"yjs"'))).toBe(true);
    expect(wedge(s.live)).toBe(true); // what applying it would have done
  });

  for (const mode of ['enforce', 'report'] as const) {
    it(`a wedged live document is frozen (${mode} mode): writers and joiners get 1013 live_wedged, the page heals, nobody is struck`, () => {
      const logs: string[] = [];
      const { doc: base, pA } = listPage();
      const s = harness({ base, guard: mode === 'report' ? reportGuard(logs) : undefined });
      const lines = () => (mode === 'report' ? logs : s.logs).filter((l) => l.startsWith('COLLAB_ORDER_DIVERGENCE ')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
      expect(s.send(s.conn('attacker'), f1(pA))).toBe('applied');
      expect(s.guard.suspectsOf(s.live)).toEqual(['attacker']); // a suspect before the wedge
      // the wedge, server-side (any path): a stranded keyed piece, then a parent delete
      Y.applyUpdate(s.live, rawUpdate([{ client: K, clock: 0, structs: [{ origin: null, right: null, parent: idOf(qOf(s.live)), sub: 'textAlign', content: new Y.ContentAny(VALUES) }] }]));
      strandLive(s.live);
      expect(wedge(s.live)).toBe(true);
      const generation = mutationGeneration(s.live);
      expect(s.send(s.conn('editor'), honestInsert(s.live))).toBe(TRY_LATER);
      expect(lines()).toEqual([expect.objectContaining({ where: 'rebuild', outcome: 'live_wedged', suspects: [] })]);
      expect(compactionRequest(s.live)).toMatchObject({ reason: 'order_divergence', userId: null });
      expect(isDraining(s.live)).toBe(mode === 'enforce'); // report mode never drains
      // enforce: the page drains (every later frame and join gets the compacting 1013); report: never drained, still 1013
      const closed = mode === 'enforce' ? COMPACTING : TRY_LATER;
      expect(s.join(s.conn('reader', true))).toBe(closed);
      expect(s.send(s.conn('editor'), honestInsert(s.live))).toBe(closed);
      expect(lines()).toHaveLength(1); // logged once
      expect(s.guard.suspectsOf(s.live)).toEqual(['attacker']); // nobody struck: the suspicion is not spent
      expect(mutationGeneration(s.live)).toBe(generation);
      expect(liveWedged(s.live)).toBe(true); // never unwedged in place
    });
  }

  it('a join is the first to find the wedge: 1013, logged where join, the page heals', () => {
    const s = stored();
    strandLive(s.live);
    expect(wedge(s.live)).toBe(true);
    expect(s.join(s.conn('reader', true))).toBe(TRY_LATER);
    expect(s.divergence()).toEqual([expect.objectContaining({ where: 'join', outcome: 'live_wedged', suspects: [] })]);
    expect(compactionRequest(s.live)).toMatchObject({ reason: 'order_divergence' });
    expect(isDraining(s.live)).toBe(true);
    expect(s.send(s.conn('editor'), honestInsert(s.live))).toBe(COMPACTING);
  });
});
