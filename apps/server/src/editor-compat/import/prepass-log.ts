/**
 * wiki-v2 issue 1032 — what the import pre-pass's upstream code logs, counted instead of written. Fork-owned, no
 * imports.
 *
 * `import-formatter.ts` (UPSTREAM_MODIFICATIONS §324) logged a malformed link through Nest's static `Logger.warn`,
 * with the page path and the raw `href`. It runs in the converter child process now, which loads no Nest, and whose
 * stderr the engine reads to classify the child's death (converter-process.ts): text from the archive must never
 * reach it. So the formatter imports this object under the name `Logger`; a warning is counted, by context, and the
 * engine logs the counts (import-prepass.ts returns them with the op's result). Nothing from the content is kept.
 */

const counts = new Map<string, number>();

/** Stands in for Nest's static `Logger` in the pre-pass's upstream code: `warn` counts, by context. */
export const PrepassLogger = {
  warn(_message: unknown, context?: string): void {
    const key = context ?? 'warn';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  },
};

/** The counts since the last call, and a fresh start (the child runs one op at a time). */
export function takePrepassWarnings(): Record<string, number> {
  const out = Object.fromEntries(counts);
  counts.clear();
  return out;
}
