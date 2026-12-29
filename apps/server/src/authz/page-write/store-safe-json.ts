import { JSONB_EXPONENT_TEXT_MAX, isExponentForm, pgNumberText } from './jsonb-number-budget';

/**
 * CCC integration — NOT upstream Docmost code (#773, UPSTREAM_MODIFICATIONS.md §122).
 *
 * Make the collab store's serialized page JSON storable in Postgres. Postgres refuses two code points that a JS
 * string can hold: a lone UTF-16 surrogate (half an emoji) in jsonb (22P02), and U+0000 in jsonb (22P05) and text
 * (22021). Yjs writes format (mark attribute), embed and JSON content as escaped JSON, so a lone surrogate an editor
 * client sends there survives decoding (text, keys and `ContentAny` go through UTF-8 and come back as U+FFFD); NUL
 * survives everywhere. Unreplaced, either one makes `onStoreDocument` fail on every store of the page while it stays
 * open.
 *
 * Both become U+FFFD, in values and object keys: one replacement that keeps the text length and shows something was
 * replaced. Only the stored projection (`pages.content`, `text_content`, the transclusion rows) and the ADR 0019
 * digest (`doc-version.ts`) see the result. The live Y.Doc and the `pages.ydoc` bytes keep the raw value: bytea stores
 * any byte, and every later store normalizes the same state to the same JSON, so it deep-equals the row and no rewrite
 * loop starts.
 *
 * The walk follows what `JSON.stringify` (and so the postgres.js jsonb serializer) writes, because a crafted client
 * controls the SHAPE as well as the strings (#773):
 *   - `toJSON` is called first (a `Y.Map`/`Y.Array`/`Y.Text` element attribute value, a `Date`), and its result walked;
 *   - every other object is walked by its own enumerable string keys WHATEVER its prototype — an attribute named
 *     `__proto__` re-prototypes the attrs object that Yjs builds by assignment, and lib0 `readAny` does the same to a
 *     decoded object — and an object whose prototype is not `Object.prototype` or `null` is copied into a plain one;
 *   - `undefined`, functions and symbols are dropped from an object and become `null` in an array; a non-finite
 *     number becomes `null` and `-0` becomes `0` (what the row reads back, so the no-op check still converges);
 *   - a BigInt (which Yjs carries and `JSON.stringify` throws on, wedging the store the same way) becomes its decimal
 *     string;
 *   - a typed array (a `Uint8Array` from `ContentBinary`/`ContentAny`) becomes the plain object of its indices that
 *     `JSON.stringify` writes, so it deep-equals what the row reads back and a reload does not rewrite the row (#784);
 *     only legacy data holds one, since the ingress guard refuses new typed arrays (#781).
 * So the result is a plain JSON value with every string storable.
 *
 * Copy-on-write: a clean, plain input comes back as the SAME reference (nothing allocated), and the input is never
 * mutated — y-prosemirror hands back Yjs's own format and attribute objects, so writing into them would edit the live
 * document. If two keys of one object normalize to the same name, the later one (in `Object.keys` order) wins.
 *
 * Depth bound (#781, ADR 0036): a crafted client can also nest a value far deeper than any page needs, and every
 * recursive walk after `fromYdoc` (this one, the no-op check's `isDeepStrictEqual`, the digest's `stableStringify`)
 * then throws RangeError (about 10k levels) on every store. So a value nested deeper than `STORE_SAFE_MAX_DEPTH` (the
 * root is depth 0) projects as `null` — its `toJSON` is never called — and a `toJSON` that overflows the stack itself
 * (a deeply nested `Y.Map` attribute) projects as `null` too; any other throw still propagates. This walk therefore
 * recurses at most that deep, and so does everything downstream of its result. An honest page sits far inside the
 * bound: the collab ingress guard allows 128 nested elements (≈ 2 levels each, plus attributes), and the live Y.Doc
 * and `pages.ydoc` keep the raw value.
 */
export const STORE_SAFE_MAX_DEPTH = 512;

type WellFormedString = string & { isWellFormed(): boolean; toWellFormed(): string }; // Node ≥ 20; the target lib predates them

/** `s` with every lone surrogate and NUL replaced by U+FFFD; `s` itself when it holds neither. */
export function storeSafeString(s: string): string {
  if ((s as WellFormedString).isWellFormed() && !s.includes('\0')) return s;
  return (s as WellFormedString).toWellFormed().replace(/\0/g, '\uFFFD');
}

/**
 * The JSON value `JSON.stringify(value)` writes, with every string and object key made storable (see above); `value`
 * itself when it is already a plain JSON value with storable strings. Never mutates it. The static type is the input's:
 * the result has the same JSON shape, not necessarily the same runtime classes. `onChanged` is called when the result
 * is not `value` itself (something was replaced, reshaped or, over the number budget, nulled: the store's
 * `COLLAB_STORE_NORMALIZED`, #784).
 *
 * Number budget (#1493, jsonb-number-budget.ts): Postgres reads a stored jsonb number back in full decimal, so the walk
 * also totals the text the result's exponent-form numbers expand to, exactly as the driver's jsonb serializer counts
 * it. Over the budget the result is projected again with each of them as `null`, so the row, the digest and the no-op
 * check all see the bounded value; under it, every number is kept as written.
 */
export function storeSafeJson<T>(value: T, onChanged?: () => void): T {
  const walk: Walk = { chars: 0, nullExponents: false };
  let out = project(value, '', 0, walk);
  if (walk.chars > JSONB_EXPONENT_TEXT_MAX) out = project(out, '', 0, { chars: 0, nullExponents: true });
  if (onChanged && out !== value) onChanged();
  return out as T;
}

/** `storeSafeJson`'s projection and the Postgres text length of its exponent-form numbers (for the budget's specs). */
export function storeSafeProjection(value: unknown): { value: unknown; exponentChars: number } {
  const walk: Walk = { chars: 0, nullExponents: false };
  return { value: project(value, '', 0, walk), exponentChars: walk.chars };
}

/** One walk's state: the exponent-form number text it kept, and whether it writes those numbers as `null`. */
interface Walk {
  chars: number;
  nullExponents: boolean;
}

/** What `JSON.stringify` writes nothing for, inside an object (and `null` for, inside an array). */
const isUnwritable = (v: unknown): boolean => v === undefined || typeof v === 'function' || typeof v === 'symbol';

/**
 * `value` as `JSON.stringify` would see it under `key`, at nesting `depth`; `undefined` where it would write nothing,
 * `null` past the depth bound. An array index arrives as a number and becomes the string `toJSON` receives only when
 * there is a `toJSON` to call (#784).
 */
function project(input: unknown, key: string | number, depth: number, walk: Walk): unknown {
  if (depth > STORE_SAFE_MAX_DEPTH) return isUnwritable(input) ? undefined : null;
  let value = input;
  if (
    value !== null &&
    (typeof value === 'object' || typeof value === 'bigint') &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    try {
      value = (value as { toJSON(key: string): unknown }).toJSON(String(key)); // once, as JSON.stringify does
    } catch (e) {
      if (e instanceof RangeError) return null; // a toJSON that overflowed the stack (a deep Y.Map value)
      throw e;
    }
  }
  switch (typeof value) {
    case 'string':
      return storeSafeString(value);
    case 'number':
      if (!Number.isFinite(value)) return null;
      if (isExponentForm(value)) {
        if (walk.nullExponents) return null;
        walk.chars += pgNumberText(value);
      }
      return Object.is(value, -0) ? 0 : value;
    case 'bigint':
      return value.toString();
    case 'boolean':
      return value;
    case 'object':
      break;
    default:
      return undefined; // undefined, a function or a symbol: not JSON
  }
  if (value === null) return null;
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const v = project(value[i], i, depth + 1, walk) ?? null;
      if (!Object.is(v, value[i])) (out ??= value.slice())[i] = v; // Object.is: -0 → 0 is a change
    }
    return out ?? value;
  }
  const proto = Object.getPrototypeOf(value);
  const plain = proto === Object.prototype || proto === null;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  // A non-plain object is always copied into a plain one; a plain one only once something in it changes.
  let out: Record<string, unknown> | undefined = plain ? undefined : {};
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const key = storeSafeString(k);
    const v = project(obj[k], k, depth + 1, walk);
    if (!out && (v === undefined || key !== k || !Object.is(v, obj[k]))) {
      out = Object.create(proto) as Record<string, unknown>;
      for (let j = 0; j < i; j++) put(out, keys[j], obj[keys[j]]);
    }
    if (out && v !== undefined) put(out, key, v);
  }
  return out ?? value;
}

/** An own, enumerable property — even for a `__proto__` key, which plain assignment would turn into a prototype. */
const put = (o: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(o, key, { value, enumerable: true, writable: true, configurable: true });
};
