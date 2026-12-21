import { ClsServiceManager } from 'nestjs-cls';

/**
 * CCC authorization integration — NOT upstream Docmost code (ADR 0026 §4, ADR 0059 §4: a client re-read sent at the
 * commit can reach the PDP before the change does).
 *
 * Work a narrowing write defers until the PDP enforces it, typically a socket event that makes clients re-read through
 * the API. The settle interceptor opens a deferral in the request's CLS before the handler of a route it settles and
 * drains it once the settle resolves, whatever the verdict, or when the handler fails or the request is torn down.
 * Outside such a request (native mode, the settle switched off, an unsettled route, no request scope) the work runs at
 * once. CONTRACT: work is fire-and-forget (never awaits, never throws) and is called after the commit, never inside a
 * transaction.
 */
const DEFERRAL_CLS_KEY = 'ccc.narrowingSettle.deferral';

export interface SettleDeferral {
  queued: Array<() => void>;
  /** Drained: later work runs at once (a request torn down before its handler finished). */
  drained: boolean;
}

/** Run `work` after this request's narrowing settle, or now when the request is not under one. */
export function afterNarrowingSettle(work: () => void): void {
  const deferral = currentDeferral();
  if (deferral && !deferral.drained) {
    deferral.queued.push(work);
    return;
  }
  runSafely(work);
}

/** The interceptor's half: open this request's deferral (null without a request scope: then nothing is deferred). */
export function openSettleDeferral(): SettleDeferral | null {
  try {
    const cls = ClsServiceManager.getClsService();
    if (!cls?.isActive()) return null;
    const deferral: SettleDeferral = { queued: [], drained: false };
    cls.set(DEFERRAL_CLS_KEY, deferral);
    return deferral;
  } catch {
    return null;
  }
}

/** Run everything deferred so far, once; idempotent. */
export function drainSettleDeferral(deferral: SettleDeferral | null): void {
  if (!deferral || deferral.drained) return;
  deferral.drained = true;
  const queued = deferral.queued.splice(0);
  for (const work of queued) runSafely(work);
}

function currentDeferral(): SettleDeferral | undefined {
  try {
    const cls = ClsServiceManager.getClsService();
    if (!cls?.isActive()) return undefined;
    return cls.get<SettleDeferral | undefined>(DEFERRAL_CLS_KEY);
  } catch {
    return undefined;
  }
}

/** The work handles its own failures; this only keeps one that throws from reaching the response. */
function runSafely(work: () => void): void {
  try {
    work();
  } catch {
    // fire-and-forget by contract
  }
}
