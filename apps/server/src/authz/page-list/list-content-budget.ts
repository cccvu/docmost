/**
 * CCC integration — NOT upstream Docmost code.
 *
 * Where a list response ends under a content byte budget; shared by the trash list (`trash-content.ts`) and the
 * comment list (`comment-resolution/comment-list-content.ts`), which each read a running total of content bytes in
 * list order and encode their own `nextCursor` after the last row kept.
 */

export interface ContentBudgetCut {
  /** `over[i]`: row i's running total is past the budget, so its content is left out. */
  over: boolean[];
  /** How many leading rows the response keeps. */
  keep: number;
}

/**
 * A forward page keeps the rows before the first one past `budget`, and always its first row. A backward page
 * (`beforeCursor` only) keeps every row, since its cursors walk the other way; its rows past the budget are flagged.
 * `totals` may be strings (int8 without the driver's parser): they are compared as numbers.
 */
export function contentBudgetCut(totals: ReadonlyArray<number | string>, budget: number, backward: boolean): ContentBudgetCut {
  const over = totals.map((t) => Number(t) > budget);
  const first = over.indexOf(true);
  const keep = !backward && first !== -1 ? Math.max(first, 1) : totals.length;
  return { over, keep };
}
