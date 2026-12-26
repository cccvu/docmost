import * as Y from 'yjs';
import {
  cpuTimeDeadline,
  DOC_NAME,
  MAX_RUNNER_FACTOR,
  processCpuMs,
  REFERENCE_YJS_GRAVITON2_MS,
  referenceSampleMs,
  sameWindowSpend,
  spendVerdict,
  syncFrame,
  windowFactor,
  type SpendWindow,
} from './collab-ingress.testkit';
import type { DeadlineRunner } from './deadline';
import { T_FRAME_MS } from './doc-bounds';
import { SocketLimitLog } from './socket-limit-log';
import { markRowCovered } from '../page-write/reconcile-store';
import { CollabUpdateGuard, USER_COLLAB_CPU_BURST_MS } from './update-guard';

/**
 * #816 (ADR 0036) self-test of the same-window CPU-spend check honest-concurrency.spec.ts relies on: the spend is
 * scaled by a reference factor sampled immediately around it, and the check must still fail a real CPU-bound
 * regression, and fail closed past MAX_RUNNER_FACTOR rather than scale further.
 */
const REF = REFERENCE_YJS_GRAVITON2_MS;
const BURST = USER_COLLAB_CPU_BURST_MS;
const BOUND = BURST / 2;
const at = (factor: number, n = 3): number[] => Array.from({ length: n }, () => factor * REF);

describe('the same-window factor and verdict', () => {
  it('fast samples give factor 1', () => {
    expect(windowFactor([20, 25, 30])).toBe(1);
  });

  it('slow samples give median / REFERENCE_YJS_GRAVITON2_MS', () => {
    expect(windowFactor([2.5 * REF, 2 * REF, 3 * REF])).toBeCloseTo(2.5, 9);
  });

  it('the factor is never below 1', () => {
    for (const ms of [0, 1, REF / 2, REF * 0.999]) expect(windowFactor([ms, ms, ms])).toBe(1);
  });

  it('the median resists one outlier, with an odd or an even count', () => {
    expect(windowFactor([2 * REF, 2 * REF, 50 * REF])).toBeCloseTo(2, 9);
    expect(windowFactor([...at(2, 5), 50 * REF])).toBeCloseTo(2, 9);
  });

  it('an even count takes the mean of the two middle samples', () => {
    expect(windowFactor([...at(1), ...at(3)])).toBeCloseTo(2, 9);
  });

  it('sameWindowSpend samples three before the run and three only after the unload', async () => {
    const order: string[] = [];
    let n = 0;
    const sample = (): number => (order.push('sample'), ++n);
    const window = await sameWindowSpend(
      'order',
      (before) => {
        order.push(`run with ${before.length}`);
        const unload = async (): Promise<void> => {
          await Promise.resolve();
          order.push('unload');
        };
        return { spendMs: 7, unload };
      },
      sample,
    );
    expect(order).toEqual(['sample', 'sample', 'sample', 'run with 3', 'unload', 'sample', 'sample', 'sample']);
    expect(window).toEqual({ label: 'order', spendMs: 7, samplesMs: [1, 2, 3, 4, 5, 6] });
  });

  it('empty samples throw', () => {
    expect(() => windowFactor([])).toThrow(/no reference samples/);
  });

  it('a scaled spend under the bound is within bound', () => {
    expect(spendVerdict([{ label: 'quiet', spendMs: BOUND - 1, samplesMs: at(0.2) }], BOUND)).toBe('within bound');
  });

  it('a scaled spend exactly at the bound fails (the bound is strict)', () => {
    expect(spendVerdict([{ label: 'at bound', spendMs: BOUND, samplesMs: at(0.2) }], BOUND)).toMatch(/^FAIL at bound:/m);
  });

  it('a spend over the bound fails with a table naming its window', () => {
    const verdict = spendVerdict(
      [
        { label: 'quiet', spendMs: BOUND / 2, samplesMs: at(0.2) },
        { label: 'loaded', spendMs: BOUND * 1.5, samplesMs: at(0.2) },
      ],
      BOUND,
    );
    expect(verdict).toMatch(/^FAIL loaded:/m);
    expect(verdict).not.toMatch(/FAIL quiet:/);
  });

  it(`a factor above MAX_RUNNER_FACTOR (${MAX_RUNNER_FACTOR}) fails closed even when the scaled spend is tiny`, () => {
    expect(spendVerdict([{ label: 'at-cap', spendMs: 10, samplesMs: at(MAX_RUNNER_FACTOR) }], BOUND)).toBe('within bound');
    const verdict = spendVerdict([{ label: 'contended', spendMs: 10, samplesMs: at(MAX_RUNNER_FACTOR + 0.5) }], BOUND);
    expect(verdict).toMatch(/^FAIL contended:.*too contended/m);
  });

  it('a raw spend that passes only by scaling passes, and the same spend at factor 1 fails', () => {
    const spendMs = BOUND * 1.8;
    expect(spendVerdict([{ label: 'slow runner', spendMs, samplesMs: at(2) }], BOUND)).toBe('within bound');
    expect(spendVerdict([{ label: 'fast runner', spendMs, samplesMs: at(0.5) }], BOUND)).toMatch(/^FAIL fast runner:/m);
  });
});

/**
 * One editor's 400-paragraph paste through a real enforcing guard on the CPU clock (as honest-concurrency.spec.ts
 * builds it), measured in its own window by the same `sameWindowSpend` honest-concurrency.spec.ts uses.
 */
describe('the check over a real guard', () => {
  type Live = Y.Doc & { name: string; getConnections: () => unknown[] };
  const USER = 'editor';

  async function pasteWindow(label: string, runWithDeadline: DeadlineRunner, beforeSend?: (samplesMs: readonly number[]) => void) {
    const live = new Y.Doc() as Live;
    live.name = DOC_NAME;
    live.getConnections = () => [];
    markRowCovered(live, Y.encodeStateAsUpdate(live));
    const lines: string[] = [];
    const guard = new CollabUpdateGuard({
      mode: 'enforce',
      logger: { warn: (m: string) => lines.push(m) },
      limitLog: new SocketLimitLog({ warn: (m: string) => lines.push(m) }),
      now: () => 1_000_000, // no refill: the balance drops by exactly what was charged
      cpuNow: processCpuMs,
      runWithDeadline,
    });
    const editor = new Y.Doc();
    Y.applyUpdate(editor, Y.encodeStateAsUpdate(live));
    editor.clientID = 4242;
    editor.transact(() =>
      editor.getXmlFragment('default').insert(
        0,
        Array.from({ length: 400 }, (_, i) => {
          const p = new Y.XmlElement('paragraph');
          const t = new Y.XmlText();
          p.insert(0, [t]);
          t.insert(0, `${i} `.padEnd(120, 'lorem ipsum dolor sit amet '));
          t.format(2, 5, { bold: {} });
          return p;
        }),
      ),
    );
    const update = Y.encodeStateAsUpdate(editor, Y.encodeStateVector(live));
    const conn = { readOnly: false, webSocket: { close: () => undefined }, context: { user: { id: USER } } };

    let outcome = 'applied';
    let paragraphs = 0;
    const window: SpendWindow = await sameWindowSpend(label, (before) => {
      beforeSend?.(before);
      let lowest = BURST;
      try {
        guard.check({ connection: conn, document: live, update: syncFrame(update), context: conn.context });
        lowest = Math.min(lowest, guard.cpuBalance(USER));
        Y.applyUpdate(live, update, { source: 'connection', connection: conn }); // live's apply is charged too
        lowest = Math.min(lowest, guard.cpuBalance(USER));
      } catch (err: any) {
        outcome = `${err?.code} ${err?.reason}${lines.length ? ` [${lines[lines.length - 1]}]` : ''}`;
      }
      paragraphs = live.getXmlFragment('default').length;
      const unload = () => {
        live.destroy(); // the guard drops its shadow and replay log
        editor.destroy();
      };
      return { spendMs: BURST - lowest, unload };
    });
    const verdict = spendVerdict([window], BOUND);
    if (process.env.CONFLICT_SCAN_TALLY) {
      console.log(JSON.stringify({ label, outcome, spendMs: window.spendMs, factor: windowFactor(window.samplesMs), samplesMs: window.samplesMs, verdict }));
    }
    return { outcome, paragraphs, window, verdict };
  }

  it('clean: one paste is within bound', async () => {
    const r = await pasteWindow('clean paste', cpuTimeDeadline());
    expect([r.outcome, r.paragraphs]).toEqual(['applied', 400]);
    expect(r.window.spendMs).toBeGreaterThan(0); // anti-vacuity: the guard charged it
    expect(r.verdict).toBe('within bound');
  }, 120_000);

  it('a CPU-bound regression on the frame path fails the check', async () => {
    // After the frame's real deadline run, burn reference Yjs work until this call has used 1.5 × the bound at the
    // factor of the samples before it (the margin covers a slower after-half raising the window's factor). Keyed on the
    // frame deadline: on a fresh guard the first deadline call is the shadow rebuild.
    const inner = cpuTimeDeadline();
    const burn = { targetMs: Infinity, fired: 0, usedMs: 0 };
    const regressed: DeadlineRunner = <T>(fn: () => T, ms: number): T => {
      if (ms !== T_FRAME_MS) return inner(fn, ms);
      const started = processCpuMs();
      const result = inner(fn, ms);
      burn.fired++;
      const giveUpAt = performance.now() + 60_000;
      while (processCpuMs() - started < burn.targetMs) {
        referenceSampleMs();
        if (performance.now() > giveUpAt) throw new Error('the regression burn did not reach its CPU target within 60 s');
      }
      burn.usedMs = processCpuMs() - started;
      return result;
    };
    const r = await pasteWindow('regressed paste', regressed, (before) => (burn.targetMs = 1.5 * BOUND * windowFactor(before)));
    // The burn runs after the inner deadline decided, so the guard admits the frame and charges all of it: only the
    // spend check can catch it (the burn stays under the burst at factor 1; on a slower runner the debt is still spend,
    // since debt refuses only the next frame).
    expect([r.outcome, r.paragraphs, burn.fired]).toEqual(['applied', 400, 1]);
    expect(r.window.spendMs).toBeGreaterThanOrEqual(burn.usedMs);
    expect(r.verdict).toMatch(/^FAIL regressed paste:/m);
    expect(r.verdict).not.toMatch(/too contended/); // failed on the spend, not on the factor cap
  }, 120_000);
});
