/**
 * wiki-v2 issue 1032 — a compact, approximate set of archive paths that the engine sends with an import pre-pass op.
 *
 * Fork-owned, no imports: both sides load it. The converter child reads a page's references from its DOM; the engine
 * holds the archive's maps (attachment candidates, the page map). Sending a whole map with every page would copy it
 * once per page, and having the child return every key a page could look up would copy up to millions of strings back
 * onto the engine's main thread. Instead the engine sends this filter of the map's keys (one typed array, copied as
 * bytes), and the child returns only the keys the filter may hold: every key the map holds (a filter never answers
 * "absent" for an added key), plus a small fraction of others, which the engine's own map lookup then drops.
 *
 * A Bloom filter: `bits` is a power of two, `hashes` probes per key by double hashing two 32-bit FNV-1a variants over
 * the key's UTF-16 code units. About 12 bits per key (rounded up to a power of two) and 6 probes: well under 1% of
 * absent keys pass. The filter decides only what crosses the process boundary, never what is found: the engine looks
 * every returned key up in the real map.
 */

/** The filter as plain data (structured-clone safe). */
export interface KeyFilter {
  /** The bit array; its length in bits (`bits.length * 8`) is a power of two. */
  bits: Uint8Array;
  /** Probes per key. */
  hashes: number;
}

const BITS_PER_KEY = 12;
const HASHES = 6;
const MIN_BITS = 1024;
/** 2^28 bits (32 MiB): far past any archive (50,000 entries at most, wiki-v2 issue 1035); a bigger request is clamped. */
const MAX_BITS = 1 << 28;

/** An empty filter sized for `capacity` keys. */
export function createKeyFilter(capacity: number): KeyFilter {
  const wanted = Math.min(MAX_BITS, Math.max(MIN_BITS, Math.ceil(Math.max(0, capacity) * BITS_PER_KEY)));
  let bits = MIN_BITS;
  while (bits < wanted) bits *= 2;
  return { bits: new Uint8Array(bits / 8), hashes: HASHES };
}

function hashPair(key: string): [number, number] {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  // Final mixes, and an odd step so the probes walk the whole power-of-two array.
  a ^= a >>> 15;
  a = Math.imul(a, 0x2c1b3c6d);
  a ^= a >>> 12;
  b ^= b >>> 13;
  b = Math.imul(b, 0x297a2d39);
  b ^= b >>> 15;
  return [a >>> 0, (b | 1) >>> 0];
}

/** Adds `key`. */
export function addKey(filter: KeyFilter, key: string): void {
  const mask = filter.bits.length * 8 - 1;
  const [h1, h2] = hashPair(key);
  for (let i = 0; i < filter.hashes; i++) {
    const bit = (h1 + Math.imul(i, h2)) & mask;
    filter.bits[bit >>> 3] |= 1 << (bit & 7);
  }
}

/** False only when `key` was never added. */
export function mayContain(filter: KeyFilter, key: string): boolean {
  const mask = filter.bits.length * 8 - 1;
  const [h1, h2] = hashPair(key);
  for (let i = 0; i < filter.hashes; i++) {
    const bit = (h1 + Math.imul(i, h2)) & mask;
    if ((filter.bits[bit >>> 3] & (1 << (bit & 7))) === 0) return false;
  }
  return true;
}

/** Whether `value` is a filter as `createKeyFilter` makes them (what the child accepts from a payload). */
export function isKeyFilter(value: unknown): value is KeyFilter {
  if (!value || typeof value !== 'object') return false;
  const { bits, hashes } = value as Partial<KeyFilter>;
  // Not `instanceof`: a typed array deserialized by IPC may come from another realm (the jest specs).
  if (Object.prototype.toString.call(bits) !== '[object Uint8Array]' || !Number.isInteger(hashes) || (hashes as number) < 1 || (hashes as number) > 16) return false;
  const n = bits.length * 8;
  return n >= MIN_BITS && n <= MAX_BITS && (n & (n - 1)) === 0;
}
