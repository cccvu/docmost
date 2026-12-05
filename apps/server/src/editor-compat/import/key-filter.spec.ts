import { addKey, createKeyFilter, isKeyFilter, mayContain } from './key-filter';

/**
 * wiki-v2 issue 1032: the key filter the engine sends with a pre-pass op (key-filter.ts). It decides only what crosses
 * back to the engine, so it must never drop a key that was added (the subset would miss a map entry and the pass
 * would answer differently); a few absent keys passing is harmless (the engine's own lookup drops them).
 */
describe('key filter', () => {
  const keys = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}/${i.toString(36)}/file ${i}.png`);

  it('never answers "absent" for an added key (100,000 archive-like paths, unicode and NUL included)', () => {
    const added = [...keys(100_000, 'attachments'), 'é/ü.png', 'a\u0000b', '\u{1F600}.png', ''];
    const filter = createKeyFilter(added.length);
    for (const k of added) addKey(filter, k);
    expect(added.filter((k) => !mayContain(filter, k))).toEqual([]);
  });

  it('lets under 1% of absent keys through', () => {
    const filter = createKeyFilter(50_000);
    for (const k of keys(50_000, 'in')) addKey(filter, k);
    const passed = keys(200_000, 'out').filter((k) => mayContain(filter, k)).length;
    expect(passed / 200_000).toBeLessThan(0.01);
  });

  it('an empty filter holds nothing; sizes are powers of two within bounds', () => {
    const empty = createKeyFilter(0);
    expect(mayContain(empty, 'a.png')).toBe(false);
    expect(isKeyFilter(empty)).toBe(true);
    expect(isKeyFilter(createKeyFilter(250_000))).toBe(true);
    expect(isKeyFilter(createKeyFilter(1e12))).toBe(true); // clamped
  });

  it('the child accepts only a well-formed filter', () => {
    const good = createKeyFilter(10);
    expect(isKeyFilter(structuredClone(good))).toBe(true);
    expect(isKeyFilter(null)).toBe(false);
    expect(isKeyFilter({ bits: [1, 2], hashes: 6 })).toBe(false);
    expect(isKeyFilter({ bits: new Uint8Array(100), hashes: 6 })).toBe(false); // not a power of two
    expect(isKeyFilter({ bits: good.bits, hashes: 0 })).toBe(false);
    expect(isKeyFilter({ bits: good.bits, hashes: 1e9 })).toBe(false);
  });
});
