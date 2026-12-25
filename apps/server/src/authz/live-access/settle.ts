import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { maxCommittedPosition } from '../../service-bridge/authz-change-feed.service';
import { HttpAuthzClient, SettlePurpose } from '../http-authz.client';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The settle fence (ADR 0026 §4): wait until the platform's relay has projected every committed outbox row into the
 * PDP. Shared by the narrowing routes, the page-removal routines, the ACL and space grant ceilings, and the
 * post-create settles.
 */

/** The longest a removal waits for the platform to confirm the settle fence. */
export const SETTLE_MAX_MS = 3000;

const DEFAULT_SETTLE_MS = 3000;
const MAX_SETTLE_MS = 5000;

/** `AUTHZ_NARROWING_SETTLE_TIMEOUT_MS`: default 3000, clamped to 5000; `0` turns the narrowing settle into a
 *  pass-through (no wait, no header) — the tuning knob and the rollback switch. */
export function narrowingSettleTimeoutMs(raw = process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_SETTLE_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_SETTLE_MS;
  return Math.min(Math.trunc(n), MAX_SETTLE_MS);
}

/**
 * The settle wait of every other fence: the narrowing knob ({@link narrowingSettleTimeoutMs}) capped at
 * {@link SETTLE_MAX_MS}. `0` (the narrowing rollback switch) means no fence can be proven.
 */
export function purgeSettleWaitMs(raw = process.env.AUTHZ_NARROWING_SETTLE_TIMEOUT_MS): number {
  return Math.min(narrowingSettleTimeoutMs(raw), SETTLE_MAX_MS);
}

/** `ok` only when the platform confirmed the fence; otherwise `reason` says why (a short kebab-case word). */
export interface SettleResult {
  ok: boolean;
  reason?: string;
  position?: string;
}

/**
 * Settle the PDP to the max COMMITTED outbox position read now on `db` (ADR 0026 §4: never the xmin-gated head).
 * Anything but `confirmed` is `{ ok: false }`; `settleMs === 0` is `settle-disabled` with nothing read or asked.
 * `db` is the caller's transaction (the purge: read after its locks) or a pool connection with no open transaction
 * (the trash: read after its rollback — a transaction holding an xid would hold the relay back). `purpose` is passed
 * to the platform only when given.
 */
export async function settle(
  authz: Pick<HttpAuthzClient, 'settleProjection'>,
  db: KyselyDB | KyselyTransaction,
  settleMs: number,
  purpose?: SettlePurpose,
): Promise<SettleResult> {
  if (settleMs === 0) return { ok: false, reason: 'settle-disabled' };
  const position = await maxCommittedPosition(db as KyselyDB);
  const settled =
    purpose === undefined
      ? await authz.settleProjection(position, settleMs)
      : await authz.settleProjection(position, settleMs, purpose);
  return settled.status === 'confirmed' ? { ok: true, position } : { ok: false, reason: settled.reason, position };
}
