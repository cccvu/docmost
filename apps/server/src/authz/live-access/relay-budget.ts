import type { FastifyReply } from 'fastify';
import { ClsServiceManager } from 'nestjs-cls';
import { authzCallTimeoutMs } from '../http-authz.client';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The relay's response budget for one request: how long, in ms from the moment the request reached the router, the
 * caller will wait for this answer. A caller that relays under its own deadline sends it, minus what it reserves for
 * the trip, so the post-create settle (open or restricted, native or keyed) can stop in time. Any client can send the
 * header to a native route, so it may only ever SHORTEN the sender's own best-effort settle: it never lengthens a wait,
 * skips a check or changes a decision. Absent or invalid means "no budget": the settle's own cap applies. Armed per
 * request (`armRelayDeadline`) as an absolute deadline in the request's CLS, read where the settle starts.
 */

/** Request header carrying the budget, in decimal ms. */
export const RELAY_BUDGET_HEADER = 'x-ccc-relay-budget-ms';

/** The largest budget accepted; anything above it is invalid, never clamped. */
export const RELAY_BUDGET_MAX_MS = 60_000;

/** The request's CLS key holding its deadline (a `performance.now()` reading). */
export const RELAY_DEADLINE_CLS_KEY = 'ccc.relayDeadline';

/**
 * What a create still does after its settle, before it answers: the view check (`validateCanViewWithPermissions`)
 * makes this many SEQUENTIAL PDP calls (the space role, then the page's own permissions), each bounded by
 * {@link authzCallTimeoutMs}. Pinned against the real check by `view-check-reserve.spec.ts`.
 */
export const VIEW_CHECK_PDP_CALLS = 2;

/**
 * An allowance for the view check's lineage read (one recursive query, run only when the PDP answers no view and not
 * locked). That read has no timeout of its own, so this is an allowance, not a derived bound.
 */
export const VIEW_CHECK_LINEAGE_ALLOWANCE_MS = 250;

/** `1`..`60000` in plain decimal digits (no sign, no leading zero, no fraction, no exponent) → the number; else undefined. */
export function parseRelayBudgetMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !/^[1-9][0-9]{0,4}$/.test(raw)) return undefined;
  const ms = Number(raw);
  return ms <= RELAY_BUDGET_MAX_MS ? ms : undefined;
}

/** The time a create reserves after its settle for the view check: 3250 ms with the default PDP call timeout. */
export function viewCheckReserveMs(): number {
  return VIEW_CHECK_PDP_CALLS * authzCallTimeoutMs() + VIEW_CHECK_LINEAGE_ALLOWANCE_MS;
}

/**
 * Arm this request's deadline from its budget header: `performance.now() − reply.elapsedTime + budget` (Fastify's
 * clock starts at route entry, before the body parse and the guards; a non-finite or negative reading counts as 0,
 * which starts the budget here). No header, an invalid one, or no request CLS: nothing is armed.
 */
export function armRelayDeadline(reply: FastifyReply | undefined): void {
  const budget = parseRelayBudgetMs(reply?.request?.headers?.[RELAY_BUDGET_HEADER]);
  if (budget === undefined) return;
  const raw = Number(reply?.elapsedTime);
  const elapsed = Number.isFinite(raw) && raw > 0 ? raw : 0;
  try {
    const cls = ClsServiceManager.getClsService();
    if (cls?.isActive()) cls.set(RELAY_DEADLINE_CLS_KEY, performance.now() - elapsed + budget);
  } catch {
    // No request scope: no budget.
  }
}

/**
 * What is left of this request's budget now, less `reserveMs` (what still runs after the step that asks); may be zero
 * or negative (spent). Undefined when nothing is armed.
 */
export function relayRemainingMs(reserveMs = 0): number | undefined {
  try {
    const cls = ClsServiceManager.getClsService();
    if (!cls?.isActive()) return undefined;
    const deadline = cls.get<number | undefined>(RELAY_DEADLINE_CLS_KEY);
    if (typeof deadline !== 'number' || !Number.isFinite(deadline)) return undefined;
    return deadline - performance.now() - reserveMs;
  } catch {
    return undefined;
  }
}
