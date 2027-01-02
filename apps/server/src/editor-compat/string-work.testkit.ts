/**
 * CCC #1753 — counted work for the linearity specs, so a proof needs no clock: the growth bound, the one patch helper
 * the meters install with, and a string-work meter. Test-only (`.testkit.ts`).
 *
 * The meter counts the characters string and regex built-ins work over.
 * A regex `exec` (`replace`, `test`, `match` and `split` with a regex reach it) is charged the span it reads; a String
 * method 1 for an accessor, the span a search reads, the length a copy returns. Not counted: backtracking inside one
 * `exec` (hence `regexes`, for a reviewed list) and index reads (`s[i]` in a loop).
 */
export interface StringWork<T> {
  result: T;
  work: number;
  /** Every regex run, in first-run order, with the longest input it ran over. */
  regexes: Map<string, number>;
}

/** Linear work grows 2× per doubling and quadratic 4×; `growth` is held to this. */
export const MAX_GROWTH = 2.1;

/**
 * Work added from 2n to 4n units over work added from n to 2n: 2 for linear, 4 for quadratic. NaN unless the work grew
 * at both steps, so a meter that stalled fails both `<= MAX_GROWTH` and a control's `> MAX_GROWTH`.
 */
export const growth = ([n, twice, four]: readonly number[]): number =>
  twice > n && four > twice ? (four - twice) / (twice - n) : NaN;

export type Method = (this: any, ...args: any[]) => any;
export type Patch = readonly [target: object, key: string, replace: (original: Method) => Method];

/** Puts `replace(original)` at `target[key]`; the function returned puts the original property back. */
export function patch(...[target, key, replace]: Patch): () => void {
  const own = Object.getOwnPropertyDescriptor(target, key);
  const original = (target as Record<string, Method>)[key];
  // an inherited method gets the own property an assignment would make, and loses it on restore
  const slot = own ?? { writable: true, enumerable: true, configurable: true };
  Object.defineProperty(target, key, { ...slot, value: replace(original) });
  return () => {
    if (own) Object.defineProperty(target, key, own);
    else delete (target as Record<string, unknown>)[key];
  };
}

/** Runs `fn` with every patch in place; each is restored, in reverse, when it returns or throws. */
export function withPatches<T>(patches: readonly Patch[], fn: () => T): T {
  const restores: Array<() => void> = [];
  try {
    for (const p of patches) restores.push(patch(...p));
    return fn();
  } finally {
    for (let i = restores.length - 1; i >= 0; i--) restores[i]();
  }
}

type Charge = (self: string, args: any[], out: any) => number;

const accessor: Charge = () => 1;
const copy: Charge = (_self, _args, out) => out.length;
const search: Charge = (self, [needle, from = 0], out) => {
  const at = typeof out === 'number' ? out : out ? self.length : -1;
  return at < 0 ? self.length - from : at - from + String(needle).length;
};
const searchBack: Charge = (self, [needle, from = self.length], out) =>
  out < 0 ? from : from - out + String(needle).length;
const affix: Charge = (_self, [needle]) => String(needle).length;
/** A regex argument is charged by `exec`. */
const stringPattern: Charge = (self, [pattern]) =>
  typeof pattern === 'string' ? self.length : 0;

const STRING_CHARGES: Record<string, Charge> = {
  ...Object.fromEntries(
    ['charAt', 'charCodeAt', 'codePointAt', 'at'].map((m) => [m, accessor]),
  ),
  ...Object.fromEntries(
    [
      'slice',
      'substring',
      'substr',
      'concat',
      'repeat',
      'padStart',
      'padEnd',
      'trim',
      'trimStart',
      'trimEnd',
      'toLowerCase',
      'toUpperCase',
      'normalize',
    ].map((m) => [m, copy]),
  ),
  indexOf: search,
  includes: search,
  lastIndexOf: searchBack,
  startsWith: affix,
  endsWith: affix,
  replace: stringPattern,
  replaceAll: stringPattern,
  split: stringPattern,
};

/** Runs `fn` with `RegExp.prototype.exec` and the String methods above counted; restored when it returns or throws. */
export function countStringWork<T>(fn: () => T): StringWork<T> {
  let work = 0;
  const regexes = new Map<string, number>();
  const exec: Patch = [
    RegExp.prototype,
    'exec',
    (original) =>
      function (this: RegExp, input: unknown) {
        const text = String(input);
        const from = this.global || this.sticky ? this.lastIndex : 0;
        const match = original.call(this, text) as RegExpExecArray | null;
        // a sticky miss tries one position only
        work += match
          ? match.index + match[0].length - from
          : this.sticky
            ? 1
            : text.length - from;
        const name = String(this);
        regexes.set(name, Math.max(regexes.get(name) ?? 0, text.length));
        return match;
      },
  ];
  const strings = Object.entries(STRING_CHARGES).map(
    ([key, charge]): Patch => [
      String.prototype,
      key,
      (original) =>
        function (this: unknown, ...args: any[]) {
          const out = original.apply(this, args);
          work += charge(this as string, args, out);
          return out;
        },
    ],
  );
  const result = withPatches([exec, ...strings], fn);
  return { result, work, regexes };
}
