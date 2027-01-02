/**
 * Counts the characters string and regex built-ins work over, so a linearity proof needs no clock. Fork-owned.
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

type Method = (this: unknown, ...args: any[]) => any;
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
  const saved: Array<[object, string, PropertyDescriptor]> = [];
  const wrap = (
    proto: object,
    key: string,
    make: (original: Method) => Method,
  ) => {
    const descriptor = Object.getOwnPropertyDescriptor(proto, key)!;
    saved.push([proto, key, descriptor]);
    Object.defineProperty(proto, key, {
      ...descriptor,
      value: make(descriptor.value),
    });
  };
  try {
    wrap(
      RegExp.prototype,
      'exec',
      (exec) =>
        function (this: RegExp, input: unknown) {
          const text = String(input);
          const from = this.global || this.sticky ? this.lastIndex : 0;
          const match = exec.call(this, text) as RegExpExecArray | null;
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
    );
    for (const [key, charge] of Object.entries(STRING_CHARGES)) {
      wrap(
        String.prototype,
        key,
        (original) =>
          function (this: unknown, ...args: any[]) {
            const out = original.apply(this, args);
            work += charge(this as string, args, out);
            return out;
          },
      );
    }
    return { result: fn(), work, regexes };
  } finally {
    for (const [proto, key, descriptor] of saved)
      Object.defineProperty(proto, key, descriptor);
  }
}

export const MAX_GROWTH = 2.1;

/** Work added from 2n to 4n units over work added from n to 2n: 2 for linear, 4 for quadratic. */
export const growthRatio = ([n, twice, four]: number[]) =>
  (four - twice) / (twice - n);
