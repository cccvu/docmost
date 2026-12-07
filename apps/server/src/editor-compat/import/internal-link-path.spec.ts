import { anchorIdFor } from './import-anchors';
import { resolveInternalLink, resolveInternalLinkPath } from './internal-link-path';

/**
 * wiki-v2 issue 1053: a link's `#fragment` is split off the RAW href before anything is decoded, resolved separately
 * as the target page's anchor id, and never part of the archive path (upstream kept it there, so a link with a
 * fragment never matched a page).
 */
describe('resolveInternalLink', () => {
  it('splits the fragment off the path and carries it as the target anchor id', () => {
    expect(resolveInternalLink('Other.html#Install-Guide', 'docs/a.md')).toEqual({ path: 'docs/Other.html', anchorId: 'anchor-Install-Guide' });
    expect(resolveInternalLink('sub/Target%20Two.md#heading', 'docs/a.md')).toEqual({ path: 'docs/sub/Target Two.md', anchorId: 'anchor-heading' });
    expect(resolveInternalLink('Other.html', 'docs/a.md')).toEqual({ path: 'docs/Other.html', anchorId: null });
    expect(resolveInternalLink('Other.html#', 'docs/a.md')).toEqual({ path: 'docs/Other.html', anchorId: null });
  });

  it('a same-page #x has no path (never a self link)', () => {
    expect(resolveInternalLink('#x-1', 'docs/a.md')).toEqual({ path: null, anchorId: 'anchor-x-1' });
    expect(resolveInternalLink('#', 'docs/a.md')).toEqual({ path: null, anchorId: null });
    expect(resolveInternalLinkPath('#x-1', 'docs/a.md')).toBeNull();
  });

  it('an escaped %23 stays in the file name; only the first raw # starts the fragment', () => {
    expect(resolveInternalLink('a%23b.html#sec-1', 'docs/x.md')).toEqual({ path: 'docs/a#b.html', anchorId: 'anchor-sec-1' });
    expect(resolveInternalLink('a.html#one#two', 'x.md')).toEqual({ path: 'a.html', anchorId: `anchor-${anchorIdFor('one#two')}` });
  });

  it('decodes the path and the fragment separately; a malformed escape falls back to its raw text', () => {
    expect(resolveInternalLink('bad%E0%A4%A.html#ok-1', 'x.md')).toEqual({ path: 'bad%E0%A4%A.html', anchorId: 'anchor-ok-1' });
    expect(resolveInternalLink('Other.html#bad%E0%A4%A', 'x.md')).toEqual({ path: 'Other.html', anchorId: `anchor-${anchorIdFor('bad%E0%A4%A')}` });
    expect(resolveInternalLink('Other.html#caf%C3%A9', 'x.md')!.anchorId).toBe('anchor-cafe');
    expect(resolveInternalLink('Other.html#%E6%97%A5%E6%9C%AC', 'x.md')!.anchorId).toBe(`anchor-${anchorIdFor('日本')}`);
  });

  it('keeps an editor-form fragment verbatim', () => {
    expect(resolveInternalLink('Other.html#qwertyuiopas', 'x.md')!.anchorId).toBe('qwertyuiopas');
  });

  it('is null for a link that is never internal, fragment or not', () => {
    for (const raw of ['https://example.com/p#x', 'http://example.com/#x', '/api/files/1#x']) {
      expect(resolveInternalLink(raw, 'x.md')).toBeNull();
      expect(resolveInternalLinkPath(raw, 'x.md')).toBeNull();
    }
  });
});

describe('resolveInternalLinkPath (the path only, as linkTargetsOf reads it)', () => {
  it('is unchanged for a link without a fragment', () => {
    expect(resolveInternalLinkPath('sub\\x.md', 'docs/a.md')).toBe('docs/sub/x.md');
    expect(resolveInternalLinkPath('../Top.md', 'docs/a.md')).toBe('Top.md');
    expect(resolveInternalLinkPath('c%20d.md', 'docs/a.md')).toBe('docs/c d.md');
    expect(resolveInternalLinkPath('bad%E0%A4%A.md', 'docs/a.md')).toBe('docs/bad%E0%A4%A.md');
  });

  it('drops the fragment, so a link with one finds its page', () => {
    expect(resolveInternalLinkPath('Guide.md#section', 'Home.md')).toBe('Guide.md');
  });
});
