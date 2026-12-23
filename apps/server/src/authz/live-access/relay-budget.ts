/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * The relay's response budget for one request: how long, in ms from the moment the request reached the router, the
 * caller will wait for this answer. A caller that relays under its own deadline sends it, minus what it reserves for
 * the trip, so a best-effort step after the write (the post-create settle) can stop in time. Only ever SHORTENS such a
 * step: absent or invalid means "no budget", the step's own cap applies.
 */

/** Request header carrying the budget, in decimal ms. */
export const RELAY_BUDGET_HEADER = 'x-ccc-relay-budget-ms';

/** The largest budget accepted; anything above it is invalid, never clamped. */
export const RELAY_BUDGET_MAX_MS = 60_000;

/** `1`..`60000` in plain decimal digits (no sign, no leading zero, no fraction, no exponent) → the number; else undefined. */
export function parseRelayBudgetMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !/^[1-9][0-9]{0,4}$/.test(raw)) return undefined;
  const ms = Number(raw);
  return ms <= RELAY_BUDGET_MAX_MS ? ms : undefined;
}

/**
 * The budget left after `elapsedMs` (Fastify's `reply.elapsedTime`: `performance.now()` since route entry, before body
 * parsing). May be zero or negative (spent). Undefined when the header is absent or invalid. A non-finite or negative
 * `elapsedMs` counts as 0.
 */
export function remainingRelayBudgetMs(raw: unknown, elapsedMs: number): number | undefined {
  const budget = parseRelayBudgetMs(raw);
  if (budget === undefined) return undefined;
  return budget - (Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0);
}
