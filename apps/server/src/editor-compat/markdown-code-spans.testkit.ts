/**
 * CCC — a naive reader of inline code spans, the reference the code-span specs check editor-ext
 * `ccc/markdown/code-spans.ts` against. Test-only (`.testkit.ts`).
 */

/**
 * Which characters of `s` are in a code span: each line read left to right by the plain rule, with no index. A span is
 * a backtick run closed by the next run of exactly the same length on the same line; outside a span, `\`` and `\\` are
 * escapes.
 */
export function naiveInCode(s: string): boolean[] {
  const code: boolean[] = new Array(s.length).fill(false);
  let lineStart = 0;
  for (const line of s.split('\n')) {
    let j = 0;
    while (j < line.length) {
      if (line[j] === '\\' && (line[j + 1] === '`' || line[j + 1] === '\\')) {
        j += 2;
        continue;
      }
      if (line[j] !== '`') {
        j++;
        continue;
      }
      let e = j;
      while (line[e] === '`') e++;
      let close = -1;
      for (let k = e; k < line.length && close === -1; ) {
        if (line[k] !== '`') {
          k++;
          continue;
        }
        let r = k;
        while (line[r] === '`') r++;
        if (r - k === e - j) close = k;
        k = r;
      }
      if (close === -1) {
        j = e;
        continue;
      }
      for (let k = j; k < close + e - j; k++) code[lineStart + k] = true;
      j = close + e - j;
    }
    lineStart += line.length + 1;
  }
  return code;
}
