/**
 * #1493 test helpers shared by jsonb-number-budget.spec.ts and its pg spec. NOT a jest suite (the `.testkit.ts` suffix
 * keeps it out of the runtime image and the jest testRegex).
 */

/** The doubles next to `x` (x > 0): one ulp down and one ulp up. */
export const neighbours = (x: number): [number, number] => {
  const f = new Float64Array([x]);
  const b = new BigInt64Array(f.buffer);
  const v = b[0];
  b[0] = v - 1n;
  const down = f[0];
  b[0] = v + 1n;
  return [down, f[0]];
};

/** The sweep: powers of ten 1e-330…1e308 with several mantissas, the extremes and both sides of each threshold. */
export const NUMBER_SWEEP: number[] = (() => {
  const out: number[] = [Number.MIN_VALUE, Number.MAX_VALUE, -Number.MIN_VALUE, -Number.MAX_VALUE, 0, -0, 1, -1, 1.5];
  for (let e = -330; e <= 308; e++) {
    for (const m of ['1', '1.5', '9.999999999999999', '1.2345678901234567', '3']) {
      const n = Number(`${m}e${e}`);
      out.push(n, -n);
    }
  }
  for (const t of [1e21, 1e-6]) {
    const [down, up] = neighbours(t);
    out.push(t, down, up, -t, -down, -up);
  }
  return out;
})();
