jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase().replace(/\s+/g, '-') }));

import { formatImportHtml, normalizeImportHtml } from '../../integrations/import/utils/import-formatter';
import { loadImportHtml } from './bounded-html';

/**
 * wiki-v2 issue 1080: newer Notion exports (docmost#2865). A callout is an `<aside class="callout">` and the page
 * icon is an empty `<span class="icon" data-emoji="…">`. Both convert as the older `<figure class="callout">` and
 * text icon do (§329). An aside converts only in Notion's two-div shape: any other `aside.callout` (common in
 * other sites' exports) is left exactly as it was, so none of its content is dropped.
 */

function normalized(body: string): string {
  const $ = loadImportHtml(`<html><body>${body}</body></html>`);
  normalizeImportHtml($, $.root());
  return $('body').html()!.trim();
}

async function pageIcon(header: string): Promise<string | undefined> {
  const out = await formatImportHtml({
    html: `<html><body>${header}<p>b</p></body></html>`,
    currentFilePath: 'docs/Current.html',
    filePathToPageMetaMap: new Map(),
    creatorId: 'u1',
    sourcePageId: 'p-current',
    workspaceId: 'w1',
  });
  return out.pageIcon ?? undefined;
}

describe('Notion markup (import-formatter §329, #1080)', () => {
  it('an aside callout in Notion\'s shape becomes a callout holding its content', () => {
    expect(
      normalized(
        '<aside class="callout"><div><span class="icon" data-emoji="💡"></span></div><div><p>x</p><p>y</p></div></aside>',
      ),
    ).toBe('<div data-type="callout" data-callout-type="info"><p>x</p><p>y</p></div>');
  });

  it('the older figure callout still converts', () => {
    expect(
      normalized('<figure class="callout"><div><span class="icon">💡</span></div><div><p>x</p></div></figure>'),
    ).toBe('<div data-type="callout" data-callout-type="info"><p>x</p></div>');
  });

  it.each([
    ['loose children around the divs', '<aside class="callout"><p>Lead</p><div><p>one</p></div><div><p>two</p></div><p>tail</p></aside>'],
    ['nested divs', '<aside class="callout"><div><p>a</p><div><p>b</p></div></div></aside>'],
    ['loose text beside two divs', '<aside class="callout">Lead<div><p>one</p></div><div><p>two</p></div></aside>'],
    ['three divs', '<aside class="callout"><div><p>one</p></div><div><p>two</p></div><div><p>three</p></div></aside>'],
  ])('any other aside callout is left as it is (%s)', (_name, html) => {
    expect(normalized(html)).toBe(html);
  });

  it('the page icon is read from data-emoji', async () => {
    await expect(
      pageIcon('<header><div class="page-header-icon"><span class="icon" data-emoji="🚀"></span></div></header>'),
    ).resolves.toBe('🚀');
  });

  it('a text page icon is still read', async () => {
    await expect(
      pageIcon('<header><div class="page-header-icon"><span class="icon">🚀</span></div></header>'),
    ).resolves.toBe('🚀');
  });
});
