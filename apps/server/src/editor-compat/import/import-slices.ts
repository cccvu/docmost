/**
 * wiki-v2 issue 1032 — the zip import's tree build, in bounded synchronous slices. Fork-owned; used by
 * file-import-task.service.ts (UPSTREAM_MODIFICATIONS §176), notion-folder-index.ts and import-page-levels.ts.
 *
 * `FileImportTaskService.processGenericImport` builds the page tree (page map, folder placeholders, Notion matching,
 * parents, sibling order, positions, levels) on the engine's main thread before its transaction. Every step is linear
 * (or n log n for the sibling sort), but an archive could hold 250,000 entries (50,000 since wiki-v2 issue 1035), and
 * the steps ran back to back with no turn of the event loop: ~1.7 s at 160k pages on a laptop, so every other request
 * waited for it. Each long loop now counts its work here and gives the event loop a turn once a slice's budget is
 * spent.
 *
 * A UNIT is about one page's work in a loop (a few µs): a loop charges 1 per page, or the number of path segments it
 * walks for that page. `IMPORT_SLICE_UNITS` units per slice is ~10 ms on a laptop at the heaviest per-page cost
 * measured (the page map: ~5 µs a page), well under 100 ms on production hardware. Nothing else runs between the
 * steps' own statements: the maps are local to the import, so a pause changes no result, only when it is computed.
 */

/** Units of work per synchronous slice. */
export const IMPORT_SLICE_UNITS = 2048;

/** Sibling buckets up to this size are sorted natively in one slice (~1–2 ms with `localeCompare`). */
export const NATIVE_SORT_MAX = 2048;

/** A turn of the event loop. */
export const nextTurn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

/** Counts the units a loop runs and says when to pause. One per import's tree build. */
export class ImportSlicer {
  private sinceYield = 0;
  /** The most units run between two pauses (what the slice spec checks). */
  maxSlice = 0;
  /** How many pauses were taken. */
  pauses = 0;
  /** Every unit counted (the operation-count spec). */
  total = 0;

  constructor(
    readonly unitsPerSlice: number = IMPORT_SLICE_UNITS,
    private readonly pauseFn: () => Promise<void> = nextTurn,
    /** wiki-v2 issue 1035: the import's deadline (import-deadline.ts); a pause after it aborted throws its reason. */
    private readonly signal?: AbortSignal,
  ) {}

  /** Counts `units` of work just done; true when the caller must `await slicer.pause()` before doing more. */
  due(units = 1): boolean {
    this.sinceYield += units;
    this.total += units;
    if (this.sinceYield > this.maxSlice) this.maxSlice = this.sinceYield;
    return this.sinceYield >= this.unitsPerSlice;
  }

  /** True when `units` more would overrun a slice that has already started: the caller pauses first. */
  wouldOverrun(units: number): boolean {
    return this.sinceYield > 0 && this.sinceYield + units > this.unitsPerSlice;
  }

  /** Ends the slice: one turn of the event loop. Throws the deadline's failure once it has passed (wiki-v2 issue 1035). */
  async pause(): Promise<void> {
    this.sinceYield = 0;
    this.pauses++;
    await this.pauseFn();
    this.signal?.throwIfAborted();
  }
}

/**
 * `arr.sort(cmp)` in place, in slices. Up to `NATIVE_SORT_MAX` elements it IS `arr.sort(cmp)`. Above, runs of that
 * size are sorted natively and merged pairwise, the left run winning ties: a stable merge sort. Both are stable, so
 * for a consistent comparator (a total preorder, as `localeCompare` and the position byte order are) the result is
 * exactly `arr.sort(cmp)`'s. A comparator that is not consistent (a bucket mixing pages with and without a metadata
 * position) has no defined order; above `NATIVE_SORT_MAX` its order may then differ from the native sort's, which the
 * standard leaves implementation-defined too.
 */
export async function sortSliced<T>(arr: T[], cmp: (a: T, b: T) => number, slicer: ImportSlicer): Promise<void> {
  if (arr.length <= NATIVE_SORT_MAX) {
    if (slicer.wouldOverrun(arr.length)) await slicer.pause();
    arr.sort(cmp);
    if (slicer.due(arr.length)) await slicer.pause();
    return;
  }
  let runs: T[][] = [];
  for (let i = 0; i < arr.length; i += NATIVE_SORT_MAX) {
    const run = arr.slice(i, i + NATIVE_SORT_MAX);
    if (slicer.wouldOverrun(run.length)) await slicer.pause();
    run.sort(cmp);
    runs.push(run);
    if (slicer.due(run.length)) await slicer.pause();
  }
  while (runs.length > 1) {
    const next: T[][] = [];
    for (let r = 0; r < runs.length; r += 2) {
      next.push(r + 1 < runs.length ? await mergeRuns(runs[r], runs[r + 1], cmp, slicer) : runs[r]);
    }
    runs = next;
  }
  const sorted = runs[0];
  for (let i = 0; i < sorted.length; i++) {
    arr[i] = sorted[i];
    if (slicer.due()) await slicer.pause();
  }
}

async function mergeRuns<T>(left: T[], right: T[], cmp: (a: T, b: T) => number, slicer: ImportSlicer): Promise<T[]> {
  const out: T[] = new Array(left.length + right.length);
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < left.length && j < right.length) {
    out[k++] = cmp(right[j], left[i]) < 0 ? right[j++] : left[i++];
    if (slicer.due()) await slicer.pause();
  }
  for (; i < left.length; i++) {
    out[k++] = left[i];
    if (slicer.due()) await slicer.pause();
  }
  for (; j < right.length; j++) {
    out[k++] = right[j];
    if (slicer.due()) await slicer.pause();
  }
  return out;
}
