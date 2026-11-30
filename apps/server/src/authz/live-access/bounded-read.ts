/**
 * CCC authorization integration — NOT upstream Docmost code (wiki-v2 #751).
 *
 * The live-access sweep's ONE way to read the fork DB (`LiveAccessRevalidator`, ADR 0026 #751 amendment): every read
 * bounded by a per-read timeout and a per-plane deadline, and, because postgres.js cannot cancel a hung query, a
 * per-read-kind circuit breaker with a half-open probe (the canary) over the reads it had to abandon. Pinned directly
 * by `bounded-read.spec.ts`, and through whole passes by `live-access.revalidator.spec.ts`.
 */

/** wiki-v2 #751: one fork DB read of a pass answers 'error' (unknown) after this long... */
export const READ_TIMEOUT_MS = 5_000;
/** ...and once a plane of a pass (collab, then socket.io) is this old, every read it still makes answers 'error' at
 *  once, so a hung DB ends each plane by here (plus at most one PDP call per user group already in flight) and the
 *  next sweep still runs. */
export const PASS_DEADLINE_MS = 20_000;
/**
 * wiki-v2 #751: a read that timed out is abandoned, not cancelled (postgres.js has no per-query cancel here, and the
 * pool sets no statement timeout), so on a hung DB it stays queued and runs when the DB answers again. While this
 * many abandoned reads OF ONE KIND (user, session, page, lineage: each reads its own table) are still counted, each
 * plane of a pass issues ONE read of that kind (its canary); the other reads of it wait for that canary and answer
 * 'error' (unknown) unless it answered. Kinds are counted apart, so one locked table (a migration holding `pages`) caps only its own reads while
 * the others keep flowing, and a success of one kind never lets another kind's pile grow. While a kind stays hung the
 * sweep adds at most one canary of it per plane per pass to the queries postgres.js holds for it, instead of one batch
 * more per pass; the count only decides what is issued, and a forgotten read stays queued until the DB answers or its
 * connection drops. A successful read of a kind (its canary once that table answers again) clears that kind...
 */
export const MAX_ABANDONED_READS = 4;
/** ...and an abandoned read stops counting after this long even if it never settles and no read of its kind succeeds. */
export const ABANDONED_READ_FORGET_MS = 5 * 60_000;

/**
 * wiki-v2 #736: in-process durations on the MONOTONIC clock. The global `performance` is read, so jest's fake timers
 * and spies drive it.
 */
const monotonicNow = (): number => performance.now();

/** What a bounded read reads (each its own table); abandoned reads are counted per kind (see MAX_ABANDONED_READS). */
export type ReadKind = 'user' | 'session' | 'page' | 'lineage';

/** A plane's bounded DB read: the value, or `'error'` when the read failed, timed out or came after the deadline. */
export type BoundedRead = <T>(kind: ReadKind, read: () => Promise<T>) => Promise<T | 'error'>;

/**
 * One read kind's abandoned (timed-out, still outstanding) reads; see MAX_ABANDONED_READS. `generation` moves on when
 * a read of that kind succeeds (its table answers again): every read of it abandoned before that stops counting at
 * once, so a query lost with a connection that died silently never keeps the sweep blind after the DB recovered.
 */
export interface AbandonedReads {
  count: number;
  generation: number;
}

/**
 * One plane of one pass: per read kind, its single canary read (see boundedRead), as "did it answer in time". Reads of
 * a kind that come while its canary is out wait for it, so the groups running beside the canary are not answered
 * unknown in the very pass that finds the table back.
 */
export interface PlaneReadState {
  canaries: Map<ReadKind, Promise<boolean>>;
}

const unrefTimer = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  (timer as unknown as { unref?: () => void }).unref?.();
  return timer;
};

/**
 * wiki-v2 #751: the ONE way a pass reads the fork DB. Resolves with the read's value, or `'error'` (unknown, never a
 * deny) when it rejects, throws, or has not settled after READ_TIMEOUT_MS. Once the plane that started at `passStart`
 * is PASS_DEADLINE_MS old it answers `'error'` without reading, and no read waits past that deadline either. A hung
 * read is abandoned, not cancelled (postgres.js has no per-query cancel here): its promise settles into nothing, and it
 * counts in `abandoned` (its kind's count) until it settles, ABANDONED_READ_FORGET_MS passes, or a read of its kind
 * succeeds. While MAX_ABANDONED_READS of a kind are outstanding a plane issues only ONE read of that kind per pass (its
 * canary, `plane.canaries`); the other reads of that kind wait for it (at most its own timeout). A canary that succeeds
 * proves its table answers and clears its kind, so the reads that waited, and the rest of the pass, read it normally
 * (PR 972 review N1); one that fails or hangs answers every read of that kind `'error'` for the rest of the pass and
 * adds a single read to the pile. Other kinds are untouched either way (N2). Monotonic clock
 * (wiki-v2 #736); the timers are unref'd, so they never hold the process open.
 */
export function boundedRead<T>(
  passStart: number,
  abandoned: AbandonedReads,
  plane: PlaneReadState,
  kind: ReadKind,
  read: () => Promise<T>,
): Promise<T | 'error'> {
  const left = passStart + PASS_DEADLINE_MS - monotonicNow();
  if (left <= 0) return Promise.resolve('error');
  let reportCanary: ((answered: boolean) => void) | null = null;
  if (abandoned.count >= MAX_ABANDONED_READS) {
    const canary = plane.canaries.get(kind);
    if (canary)
      return canary.then((answered) =>
        answered && abandoned.count < MAX_ABANDONED_READS
          ? boundedRead(passStart, abandoned, plane, kind, read) // the table is back: an ordinary read
          : ('error' as const),
      );
    // this read is the plane's canary for its kind
    plane.canaries.set(kind, new Promise<boolean>((r) => (reportCanary = r)));
  }
  const report = (answered: boolean) => {
    reportCanary?.(answered);
    reportCanary = null;
  };
  return new Promise<T | 'error'>((resolve) => {
    let forget: (() => void) | null = null;
    const timer = unrefTimer(() => {
      abandoned.count++;
      const generation = abandoned.generation;
      let counted = true;
      const drop = unrefTimer(() => forget?.(), ABANDONED_READ_FORGET_MS);
      forget = () => {
        if (!counted) return;
        counted = false;
        clearTimeout(drop);
        if (abandoned.generation === generation) abandoned.count--; // a success may already have cleared it
      };
      report(false);
      resolve('error');
    }, Math.min(READ_TIMEOUT_MS, left));
    const settle = (v: T | 'error', ok: boolean) => {
      clearTimeout(timer);
      forget?.(); // an abandoned read that finally settled stops counting
      if (ok && abandoned.count > 0) {
        // this kind's table answers: whatever of it is still outstanding is on a connection that will never answer,
        // or answers late
        abandoned.count = 0;
        abandoned.generation++;
      }
      report(ok);
      resolve(v);
    };
    try {
      read().then(
        (v) => settle(v, true),
        () => settle('error', false),
      );
    } catch {
      settle('error', false);
    }
  });
}

/** The revalidator's abandoned reads, one record per read kind (it keeps one for its lifetime). */
export type ReadBudget = Record<ReadKind, AbandonedReads>;

export function createReadBudget(): ReadBudget {
  return {
    user: { count: 0, generation: 0 },
    session: { count: 0, generation: 0 },
    page: { count: 0, generation: 0 },
    lineage: { count: 0, generation: 0 },
  };
}

/** One plane of one pass, started at `passStart` (monotonic ms): its bounded read over `budget`, with its own canaries. */
export function createPlaneReader(budget: ReadBudget, passStart: number): BoundedRead {
  const plane: PlaneReadState = { canaries: new Map() };
  return (kind, read) => boundedRead(passStart, budget[kind], plane, kind, read);
}
