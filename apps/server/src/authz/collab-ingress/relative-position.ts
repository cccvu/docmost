/**
 * CCC collab integration — NOT upstream Docmost code (wiki-v2 #1002, ADR 0036).
 *
 * The RelativePosition JSON shape held to the same rules wherever a client hands one to Yjs decoding: a peer's
 * awareness `cursor` (`anchor`/`head`, which every browser's y-tiptap cursor plugin resolves with
 * `Y.createRelativePositionFromJSON` and `createAbsolutePositionFromRelativePosition`, checked by the update guard's
 * `checkAwareness`) and an inline comment's `yjsSelection` (which the server's `setYjsMark` resolves on the live
 * document, checked by authz/comment-resolution's interceptor before the handler).
 *
 * Accepted is exactly what Yjs and y-tiptap write (`relativePositionToJSON`, or a `RelativePosition` serialized as is):
 *   - `type` and `item`: absent, null, or an object whose `client` and `clock` are non-negative safe integers;
 *   - `tname`: absent, null or `'default'` (the editor's only root: Yjs resolves any other name with `doc.get`, which
 *     adds that root to the document);
 *   - `assoc`: absent, null (Yjs reads it as 0) or a safe integer;
 *   - at least one of `type`, `tname`, `item` set (Yjs cannot resolve a position with none of them).
 * Unknown keys are ignored. Pure, synchronous and refuse-only: nothing here rewrites a value.
 */

const isId = (v: unknown): boolean => {
  if (v === undefined || v === null) return true;
  if (typeof v !== 'object' || Array.isArray(v)) return false;
  const { client, clock } = v as { client?: unknown; clock?: unknown };
  const natural = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0;
  return natural(client) && natural(clock);
};

export function isRelativePositionJSON(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const { type, tname, item, assoc } = v as { type?: unknown; tname?: unknown; item?: unknown; assoc?: unknown };
  if (!isId(type) || !isId(item)) return false;
  if (tname !== undefined && tname !== null && tname !== 'default') return false;
  if (assoc !== undefined && assoc !== null && !Number.isSafeInteger(assoc)) return false;
  return (type !== undefined && type !== null) || (item !== undefined && item !== null) || tname === 'default';
}

/** `anchor` and `head` both pass: an awareness cursor, or an inline comment's `yjsSelection` (other keys ignored). */
export function isAnchorHeadJSON(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const { anchor, head } = v as { anchor?: unknown; head?: unknown };
  return isRelativePositionJSON(anchor) && isRelativePositionJSON(head);
}

/** An awareness `cursor`: absent or null (no cursor shown), or an anchor/head pair (`isAnchorHeadJSON`). */
export function isCursorJSON(c: unknown): boolean {
  return c === undefined || c === null || isAnchorHeadJSON(c);
}
