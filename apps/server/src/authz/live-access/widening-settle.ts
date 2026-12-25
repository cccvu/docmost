import type { Logger } from '@nestjs/common';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { HttpAuthzClient, SETTLE_MARGIN_MS, SettlePurpose } from '../http-authz.client';
import { settle, SettleResult } from './settle';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The best-effort settle after a write that WIDENS access (a create): the caller's next request is decided by the PDP,
 * which sees the write only once the relay has projected it. Unlike a narrowing fence, an unconfirmed settle refuses
 * nothing: the write is committed, so the answer only says whether the PDP enforces it yet.
 */

/**
 * The default cap of a best-effort settle (the open create, the space create). Shorter than the fence's
 * (`purgeSettleWaitMs`, up to 3 s): it runs after the write committed, inside the caller's deadline, and a create
 * answered after that deadline reads as "outcome unknown" although it succeeded. The client adds `SETTLE_MARGIN_MS`
 * (1.5 s), so the worst case is 3.5 s; a caller that sends its remaining budget (`remainingMs`) gets less. The
 * restricted create passes its own cap (`capMs`: the fence's 3 s). A `widen` waiter never marks the relay stalled on
 * the platform.
 */
export const CREATE_SETTLE_MAX_MS = 2000;

export interface BestEffortSettle {
  /** The configured settle wait (`purgeSettleWaitMs`), capped here at `capMs`; 0 = switched off. */
  settleMs: number;
  /** The cap on the wait; default {@link CREATE_SETTLE_MAX_MS}. */
  capMs?: number;
  /** The token the pending line starts with. */
  logToken: string;
  logger: Pick<Logger, 'warn'>;
  /** What was committed, for the pending line (e.g. `the page is created`). */
  committed: string;
  /**
   * `'widen'` only when the write can only widen access (it takes nothing away), so a pending answer leaves nothing
   * open that should be closed: the platform then neither alarms on the pending outcome nor lets this wait mark the
   * relay stalled. Any write that may narrow access sends none. The space create also sends none, deliberately, so its
   * pending still alarms.
   */
  purpose?: SettlePurpose;
  /**
   * The caller's remaining response budget in ms. Absent: only the cap applies. Present: the settle answers within it
   * (`pending`, `reason=budget`, when it cannot), asks the platform to wait at most `remainingMs − SETTLE_MARGIN_MS`,
   * and asks nothing at all when that leaves under `minWaitMs`.
   */
  remainingMs?: number;
  /**
   * The shortest wait the budget may cut the platform's wait to (default 1 ms; never above the capped wait). Below it
   * the platform is not asked at all and the answer is `pending`, `reason=budget`, on this settle's own token: a
   * platform wait cut to a few ms would only turn into the platform's own pending line. Applies before the outbox read
   * and again after it.
   */
  minWaitMs?: number;
}

/** `no-room`: the budget left too little to ask anything; `expired`: the settle used the whole budget unanswered. */
type Attempt = { settled: SettleResult } | { failed: unknown } | 'no-room' | 'expired';

/** One settle, never rejecting: what `settle()` answered, or what it threw. */
function attempt(
  authz: Pick<HttpAuthzClient, 'settleProjection'>,
  db: KyselyDB,
  waitMs: number,
  purpose: SettlePurpose | undefined,
): Promise<Attempt> {
  return settle(authz, db, waitMs, purpose).then(
    (settled) => ({ settled }),
    (failed) => ({ failed }),
  );
}

function warn(opts: BestEffortSettle, line: string): void {
  try {
    opts.logger.warn(line);
  } catch {
    // A broken logger never fails the committed write.
  }
}

/** The answer for one attempt, and its one pending line. */
function report(outcome: Attempt, opts: BestEffortSettle, remainingMs?: number): 'confirmed' | 'pending' | undefined {
  const budgetMs = Math.max(0, Math.floor(remainingMs ?? 0));
  if (outcome === 'no-room') {
    warn(
      opts,
      `${opts.logToken} reason=budget remainingMs=${budgetMs}: ${opts.committed}; ` +
        "the caller's deadline left too little time to settle (nothing was asked); " +
        "the creator's next request may be refused until the PDP catches up",
    );
    return 'pending';
  }
  if (outcome === 'expired') {
    warn(
      opts,
      `${opts.logToken} reason=budget remainingMs=0 budgetMs=${budgetMs}: ${opts.committed}; ` +
        "the settle used the whole budget without an answer; the creator's next request may be refused until the PDP catches up",
    );
    return 'pending';
  }
  if ('failed' in outcome) {
    warn(
      opts,
      `${opts.logToken} reason=error: ${opts.committed}; the settle failed (${(outcome.failed as Error)?.message})`,
    );
    return 'pending';
  }
  const { settled } = outcome;
  if (settled.ok) return 'confirmed';
  if (settled.reason === 'settle-disabled') return undefined;
  warn(
    opts,
    `${opts.logToken} reason=${settled.reason}${settled.position ? ` position=${settled.position}` : ''}: ` +
      `${opts.committed}; the creator's next request may be refused until the PDP catches up`,
  );
  return 'pending';
}

/**
 * Settle the PDP to the max committed outbox position, read on `db` (a pool connection: never call it inside an
 * xid-holding transaction, which holds the relay back). `confirmed` only on a platform confirmation; `pending` (logged
 * `logToken`) on anything else, a failed outbox read or platform call included; `undefined` (nothing asked, nothing
 * logged) when the settle is switched off. Never throws.
 *
 * With `remainingMs`, the whole settle (the outbox read AND the platform call) races a timer of `remainingMs`, read on
 * the monotonic clock. The first to finish answers and logs; whatever finishes later is dropped unlogged, and once the
 * deadline has passed the platform is no longer asked (a read that finishes late makes no call); neither is it asked
 * for less than `minWaitMs`.
 */
export async function settleBestEffort(
  authz: Pick<HttpAuthzClient, 'settleProjection'>,
  db: KyselyDB,
  opts: BestEffortSettle,
): Promise<'confirmed' | 'pending' | undefined> {
  const capped = Math.min(opts.settleMs, opts.capMs ?? CREATE_SETTLE_MAX_MS);
  const remainingMs = opts.remainingMs;
  if (remainingMs === undefined) return report(await attempt(authz, db, capped, opts.purpose), opts);
  if (capped === 0) return undefined; // switched off: nothing asked, nothing logged, budget or not

  // Only a wait the budget shortened is held to the floor; a configured wait already below it is sent as before.
  const floor = Math.max(1, Math.min(opts.minWaitMs ?? 1, capped));
  const room = Math.floor(remainingMs - SETTLE_MARGIN_MS);
  if (!(room >= floor)) return report('no-room', opts, remainingMs);

  const deadline = performance.now() + remainingMs;
  let settled = false;
  /** The platform call, refused once the race is decided or the deadline passed, and never asked past it. */
  const bounded: Pick<HttpAuthzClient, 'settleProjection'> = {
    settleProjection: (position, waitMs, ...purpose) => {
      const left = Math.floor(deadline - performance.now() - SETTLE_MARGIN_MS);
      if (settled || left < floor) {
        return Promise.resolve({ status: 'pending' as const, reason: 'budget', from: 'none' as const });
      }
      return authz.settleProjection(position, Math.min(waitMs, left), ...purpose);
    },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<Attempt>((resolve) => {
    timer = setTimeout(() => resolve('expired'), remainingMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  // `attempt` never rejects, so the losing side can raise no unhandled rejection; the catch is belt and braces.
  const work = attempt(bounded, db, Math.min(capped, room), opts.purpose);
  work.catch(() => undefined);
  try {
    const outcome = await Promise.race([work, expired]);
    settled = true;
    return report(outcome, opts, remainingMs);
  } finally {
    settled = true;
    clearTimeout(timer);
  }
}
