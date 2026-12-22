import type { Logger } from '@nestjs/common';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { HttpAuthzClient, SettlePurpose } from '../http-authz.client';
import { settle } from '../page-delete/page-delete-decision';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The best-effort settle after a write that WIDENS access (a create): the caller's next request is decided by the PDP,
 * which sees the write only once the relay has projected it. Unlike a narrowing fence, an unconfirmed settle refuses
 * nothing: the write is committed, so the answer only says whether the PDP enforces it yet.
 */

/**
 * The post-create settle's own cap. Shorter than the fence's (`purgeSettleWaitMs`, up to 3 s): it runs
 * inside the relayed create's deadline (the platform's `DOCMOST_RELAY_TIMEOUT_MS`, 8 s) after the write committed,
 * and a create that outlives that deadline is answered "outcome unknown" although it succeeded. The client adds
 * `SETTLE_MARGIN_MS` (1.5 s) to it, so the worst case is 3.5 s. Kept well above the platform's
 * `STALL_MIN_WATCH_MS` (1 s): a waiter that times out with the relay cursor unmoved marks the relay stalled, which
 * fails every concurrent settle fast, so a create must not judge a stall on a 1 s blip.
 */
export const CREATE_SETTLE_MAX_MS = 2000;

export interface BestEffortSettle {
  /** The configured settle wait (`purgeSettleWaitMs`), capped here at {@link CREATE_SETTLE_MAX_MS}; 0 = switched off. */
  settleMs: number;
  /** The token the pending line starts with. */
  logToken: string;
  logger: Pick<Logger, 'warn'>;
  /** What was committed, for the pending line (e.g. `the page is created`). */
  committed: string;
  purpose?: SettlePurpose;
}

/**
 * Settle the PDP to the max committed outbox position, read on `db` (a pool connection: never call it inside an
 * xid-holding transaction, which holds the relay back). `confirmed` only on a platform confirmation; `pending` (logged
 * `logToken`) on anything else, a failed outbox read or platform call included; `undefined` (nothing asked, nothing
 * logged) when the settle is switched off. Never throws.
 */
export async function settleBestEffort(
  authz: Pick<HttpAuthzClient, 'settleProjection'>,
  db: KyselyDB,
  opts: BestEffortSettle,
): Promise<'confirmed' | 'pending' | undefined> {
  try {
    const settled = await settle(authz, db, Math.min(opts.settleMs, CREATE_SETTLE_MAX_MS), opts.purpose);
    if (settled.ok) return 'confirmed';
    if (settled.reason === 'settle-disabled') return undefined;
    opts.logger.warn(
      `${opts.logToken} reason=${settled.reason}${settled.position ? ` position=${settled.position}` : ''}: ` +
        `${opts.committed}; the creator's next request may be refused until the PDP catches up`,
    );
  } catch (e) {
    try {
      opts.logger.warn(`${opts.logToken} reason=error: ${opts.committed}; the settle failed (${(e as Error)?.message})`);
    } catch {
      // A broken logger never fails the committed write.
    }
  }
  return 'pending';
}
