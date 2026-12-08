import { getEmbedUrlAndProvider } from '@docmost/editor-ext';
import { v7 } from 'uuid';
import { InsertableBacklink } from '@docmost/db/types/entity.types';
import { Cheerio, CheerioAPI } from 'cheerio';
import slugify from '@sindresorhus/slugify';
import { normalizeTableColumnWidths } from './table-utils';
// CCC #1032: runs in the converter child (no Nest); the bounded loader, the shared link resolution, the O(1) unwrap
// (UPSTREAM_MODIFICATIONS §329)
import { loadImportHtml } from '../../../editor-compat/import/bounded-html';
import { resolveInternalLink } from '../../../editor-compat/import/internal-link-path'; // CCC #1053: with its fragment
import { unwrapNodeFromParagraphs } from '../../../editor-compat/import/paragraph-unwrap';
// CCC #1053: Notion to-do lists with their nesting (UPSTREAM_MODIFICATIONS §329)
import { convertNotionTodoLists } from '../../../editor-compat/import/notion-todo';

// Check if text contains Unicode characters (for emojis/icons)
function isUnicodeCharacter(text: string): boolean {
  return text.length > 0 && text.codePointAt(0)! > 127; // Non-ASCII characters
}

export async function formatImportHtml(opts: {
  html: string;
  currentFilePath: string;
  filePathToPageMetaMap: Map<
    string,
    { id: string; title: string; slugId: string }
  >;
  creatorId: string;
  sourcePageId: string;
  workspaceId: string;
  pageDir?: string;
  attachmentCandidates?: string[];
  spaceSlug?: string;
}): Promise<{
  html: string;
  backlinks: InsertableBacklink[];
  pageIcon?: string;
}> {
  const {
    html,
    currentFilePath,
    filePathToPageMetaMap,
    creatorId,
    sourcePageId,
    workspaceId,
  } = opts;
  const $: CheerioAPI = loadImportHtml(html); // CCC #1032
  const $root: Cheerio<any> = $.root();

  let pageIcon: string | null = null;
  // extract notion page icon
  const headerIconSpan = $root.find('header .page-header-icon .icon');

  if (headerIconSpan.length > 0) {
    const iconText = (headerIconSpan.attr('data-emoji') || headerIconSpan.text()).trim(); // CCC #1080: newer Notion exports (docmost#2865)
    if (iconText && isUnicodeCharacter(iconText)) {
      pageIcon = iconText;
    }
  }

  normalizeImportHtml($, $root);

  const backlinks = await rewriteInternalLinksToMentionHtml(
    $,
    $root,
    currentFilePath,
    filePathToPageMetaMap,
    creatorId,
    sourcePageId,
    workspaceId,
    opts.spaceSlug,
  );

  return {
    html: $root.html() || '',
    backlinks,
    pageIcon: pageIcon || undefined,
  };
}

/**
 * Contextless HTML cleanup shared by every import path.
 * - notionFormatter: no-op on non-Notion HTML (class-selector-based).
 * - xwikiFormatter: no-op on non-XWiki HTML (looks for #xwikicontent).
 * - defaultHtmlFormatter: table column widths + provider auto-embeds.
 *
 * Does NOT run rewriteInternalLinksToMentionHtml — that requires zip context.
 */
export function normalizeImportHtml(
  $: CheerioAPI,
  $root: Cheerio<any>,
): void {
  notionFormatter($, $root);
  xwikiFormatter($, $root);
  defaultHtmlFormatter($, $root);
}

export function xwikiFormatter($: CheerioAPI, $root: Cheerio<any>) {
  const $content = $root.find('#xwikicontent');
  if ($content.length) {
    $root.children().remove();
    $root.append($content.contents());
  }
}

export function defaultHtmlFormatter($: CheerioAPI, $root: Cheerio<any>) {
  normalizeTableColumnWidths($, $root);

  $root.find('a[href]').each((_, el) => {
    const $el = $(el);
    const url = $el.attr('href')!;
    const { provider } = getEmbedUrlAndProvider(url);
    if (provider === 'iframe') return;

    $el.replaceWith(embedDiv($, url, provider)); // CCC #1032
  });

  $root.find('iframe[src]').each((_, el) => {
    const $el = $(el);
    const url = $el.attr('src')!;
    const { provider } = getEmbedUrlAndProvider(url);

    $el.replaceWith(embedDiv($, url, provider)); // CCC #1032
  });
}

// CCC #1032: built with attr(), so the URL is an attribute value and never re-parsed as markup (same
// attributes, same order as upstream's string).
function embedDiv($: CheerioAPI, url: string, provider: string) {
  return $('<div>').attr({
    'data-type': 'embed',
    'data-src': url,
    'data-provider': provider,
    'data-align': 'center',
    'data-width': '640',
    'data-height': '480',
  });
}

const COLUMN_LAYOUTS = [
  '',
  '',
  'two_equal',
  'three_equal',
  'four_equal',
  'five_equal',
] as const;

export function notionFormatter($: CheerioAPI, $root: Cheerio<any>) {
  // remove page header icon and cover image
  $root.find('.page-header-icon').remove();
  $root.find('.page-cover-image').remove();

  // remove empty description paragraphs
  $root.find('p.page-description').each((_, el) => {
    if (!$(el).text().trim()) $(el).remove();
  });

  // columns
  $root.find('div.column-list').each((_, el) => {
    const $list = $(el);
    const $cols = $list.find('div.column');

    if ($cols.length <= 1) {
      $list.replaceWith($cols.html() || '');
      return;
    }

    const layout = COLUMN_LAYOUTS[$cols.length] ?? 'two_equal';
    let cells = '';
    $cols.each((_, col) => {
      const $col = $(col);
      $col.children('div[style*="display:contents"]').each((_, wrapper) => {
        $(wrapper).replaceWith($(wrapper).html() || '');
      });
      cells += `<div data-type="column">${$col.html()}</div>`;
    });

    $list.replaceWith(
      `<div data-type="columns" data-layout="${layout}">${cells}</div>`,
    );
  });

  // block math → mathBlock
  $root.find('figure.equation').each((_: any, fig: any) => {
    const $fig = $(fig);
    const tex = $fig
      .find('annotation[encoding="application/x-tex"]')
      .text()
      .trim();
    const $math = $('<div>')
      .attr('data-type', 'mathBlock')
      .attr('data-katex', 'true')
      .text(tex);
    $fig.replaceWith($math);
  });

  // inline math → mathInline
  $root.find('span.notion-text-equation-token').each((_, tok) => {
    const $tok = $(tok);
    const $prev = $tok.prev('style');
    if ($prev.length) $prev.remove();
    const tex = $tok
      .find('annotation[encoding="application/x-tex"]')
      .text()
      .trim();
    const $inline = $('<span>')
      .attr('data-type', 'mathInline')
      .attr('data-katex', 'true')
      .text(tex);
    $tok.replaceWith($inline);
  });

  // callouts
  $root
    .find('figure.callout, aside.callout') // CCC #1080: newer Notion exports (docmost#2865)
    .get()
    .reverse()
    .forEach((fig) => {
      const $fig = $(fig);
      // CCC #1080: an aside converts only in Notion's [icon div, content div] shape, so no other aside loses content
      const $content = $fig.is('aside') ? notionAsideContent($, $fig) : $fig.find('div').eq(1);
      if (!$content.length) return;
      const $wrapper = $('<div>')
        .attr('data-type', 'callout')
        .attr('data-callout-type', 'info');
      // @ts-ignore
      $content.children().each((_, child) => $wrapper.append(child));
      $fig.replaceWith($wrapper);
    });

  // to-do lists
  // CCC #1053: nested items, own checked state, inline marks and nested blocks kept (editor-compat/import/notion-todo.ts)
  convertNotionTodoLists($, $root);

  // toggle blocks
  $root
    .find('ul.toggle details')
    .get()
    .reverse()
    .forEach((det) => {
      const $det = $(det);
      const $li = $det.closest('li');
      if ($li.length) {
        $li.before($det);
        if (!$li.children().length) $li.remove();
      }
      const $ul = $det.closest('ul.toggle');
      if ($ul.length) {
        $ul.before($det);
        if (!$ul.children().length) $ul.remove();
      }
    });

  // bookmarks
  $root
    .find('figure')
    .filter((_, fig) => $(fig).find('a.bookmark.source').length > 0)
    .get()
    .reverse()
    .forEach((fig) => {
      const $fig = $(fig);
      const $link = $fig.find('a.bookmark.source').first();
      if (!$link.length) return;

      const href = $link.attr('href')!;
      const title = $link.find('.bookmark-title').text().trim() || href;

      const $newAnchor = $('<a>')
        .addClass('bookmark source')
        .attr('href', href)
        .append($('<div>').addClass('bookmark-info').text(title));

      $fig.replaceWith($newAnchor);
    });

  // remove user icons
  $root.find('span.user img.user-icon').remove();

  // remove toc
  $root.find('nav.table_of_contents').remove();
}

// CCC #1080: the second div of an aside that holds two divs and nothing else but whitespace; otherwise an empty selection.
function notionAsideContent($: CheerioAPI, $aside: Cheerio<any>): Cheerio<any> {
  const rest = $aside
    .contents()
    .toArray()
    .filter((n: any) => !(n.type === 'text' && !$(n).text().trim()));
  const divs = $aside.children('div');
  return rest.length === 2 && divs.length === 2 ? divs.eq(1) : $aside.children().slice(0, 0);
}

export function unwrapFromParagraph($: CheerioAPI, $node: Cheerio<any>) {
  // CCC #1032: the same loop, at O(1) per move (editor-compat/import/paragraph-unwrap.ts)
  unwrapNodeFromParagraphs($, $node);
}

export async function rewriteInternalLinksToMentionHtml(
  $: CheerioAPI,
  $root: Cheerio<any>,
  currentFilePath: string,
  filePathToPageMetaMap: Map<
    string,
    { id: string; title: string; slugId: string }
  >,
  creatorId: string,
  sourcePageId: string,
  workspaceId: string,
  spaceSlug?: string,
): Promise<InsertableBacklink[]> {
  const backlinks: InsertableBacklink[] = [];
  const linkedPageIds = new Set<string>(); // CCC #1032: one backlink per target page

  $root.find('a[href]').each((_, el) => {
    const $a = $(el);
    const raw = $a.attr('href')!;
    // CCC #1032: a malformed escape falls back to the raw path, unlogged (the child's output carries no content)
    // CCC #1053: the fragment is split off first and carried as the target's anchor id; a same-page `#…` has no path
    const link = resolveInternalLink(raw, currentFilePath);
    if (link === null || link.path === null) return;
    const meta = filePathToPageMetaMap.get(link.path);
    if (!meta) return;

    const linkText = $a.text().trim();
    const titleMatch =
      linkText === meta.title ||
      linkText === meta.title?.trim();

    if (titleMatch) {
      const mentionId = v7();
      const $mention = $('<span>')
        .attr({
          'data-type': 'mention',
          'data-id': mentionId,
          'data-entity-type': 'page',
          'data-entity-id': meta.id,
          'data-label': meta.title,
          'data-slug-id': meta.slugId,
          'data-creator-id': creatorId,
        })
        .text(meta.title);
      if (link.anchorId) $mention.attr('data-anchor-id', link.anchorId); // CCC #1053
      $a.replaceWith($mention);
    } else {
      const titleSlug = slugify(meta.title?.substring(0, 70) || 'untitled');
      const pageSlug = `${titleSlug}-${meta.slugId}`;
      const internalHref = spaceSlug
        ? `/s/${spaceSlug}/p/${pageSlug}`
        : `/p/${pageSlug}`;

      $a.attr('href', link.anchorId ? `${internalHref}#${link.anchorId}` : internalHref); // CCC #1053
      $a.attr('data-internal', 'true');
    }

    if (linkedPageIds.has(meta.id)) return;
    linkedPageIds.add(meta.id);
    backlinks.push({ sourcePageId, targetPageId: meta.id, workspaceId });
  });

  return backlinks;
}
