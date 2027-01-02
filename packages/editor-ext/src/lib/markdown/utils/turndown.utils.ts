import * as _TurndownService from '@joplin/turndown';
import * as TurndownPluginGfm from '@joplin/turndown-plugin-gfm';
import { getBasename } from './basename';
import { stripTableColgroups } from '../../ccc/markdown/strip-colgroup'; // CCC #145
import { collapseTableCellBreaks } from '../../ccc/markdown/table-row-breaks'; // CCC #145
import { taskItemMarkdown, withEmptyFirstParagraph } from '../../ccc/markdown/task-item'; // CCC #145, #1709
import { summaryOf } from '../../ccc/markdown/turndown-node'; // CCC #145
import { detailsContentMarkdown, detailsSummaryRule, summaryHtml } from '../../ccc/markdown/details'; // CCC #756, #1415
import { installLiteralTextRules } from '../../ccc/markdown/literal-escape'; // CCC #756
import { installMarkEdgeBreakRules } from '../../ccc/markdown/mark-edge-breaks'; // CCC #1502, #1573
import { paragraphMarkdown } from '../../ccc/markdown/paragraph-markdown'; // CCC #1573, #1582
import { keepMathBlockSource, mathBlockMarkdown } from '../../ccc/markdown/math-block-source'; // CCC #1445
import { mathInlineMarkdown } from '../../ccc/markdown/math-inline-source'; // CCC #1554
import { endGluedUrls } from '../../ccc/markdown/url-ends'; // CCC #1587, #1591, #1620
import { installMediaRules } from '../../ccc/markdown/media-markdown'; // CCC #1594
import { tablesKeepingPipes } from '../../ccc/markdown/table-cells'; // CCC #1621
import { listItemIndexer } from '../../ccc/markdown/list-item-index'; // CCC #1747
import { installNestedListStart } from '../../ccc/markdown/nested-list-start'; // CCC #1798

// CJS/ESM interop: .default exists in Vite, not in NestJS
const TurndownService = (_TurndownService as any).default || _TurndownService;

function sanitizeMdLinkText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/([\[\]!])/g, '\\$1')
    .replace(/[\r\n]+/g, ' ');
}

export function htmlToMarkdown(html: string): string {
  const turndownService = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    hr: '---',
    bulletListMarker: '-',
    emDelimiter: '*', // CCC #1502: CommonMark reads `*` inside a word as emphasis, never `_`, so intraword italics round-trip
  });
  installLiteralTextRules(turndownService); // CCC #756, #1582, #1588, #1589: text (`==`, `~`, `<`, `&`) stays literal; link and heading rules

  turndownService.use([
    tablesKeepingPipes(TurndownPluginGfm.tables), // CCC #1621: each cell pipe is escaped on its own
    TurndownPluginGfm.strikethrough,
    TurndownPluginGfm.highlightedCodeBlock,
    taskList,
    callout,
    preserveDetail,
    listParagraph,
    orderedListItem,
    mathInline,
    mathBlock,
    iframeEmbed,
    image,
    video,
  ]);
  installMarkEdgeBreakRules(turndownService); // CCC #1502, #1573: edge breaks go outside a mark, heading breaks are <br>; after use(): the strike rule wins
  installMediaRules(turndownService); // CCC #1594: media alt, label, source and title read back as written; after use(): these rules win
  installNestedListStart(turndownService); // CCC #1798: a nested list from a start other than 1 stays a list; after use(): wins over the stock list rule
  // CCC #145: no <colgroup> (phantom header row); cell <br> → space in table rows only (literal <br> in code survives)
  // CCC #1445: block formulas keep their line breaks (Turndown collapses whitespace before any rule runs); it may
  // return a DOM node, so it stays the last step before turndown()
  return collapseTableCellBreaks(turndownService.turndown(keepMathBlockSource(endGluedUrls(stripTableColgroups(html))))); // CCC #1587, #1591, #1620: a bare URL that would not read back is written as a link
}

function listParagraph(turndownService: _TurndownService) {
  turndownService.addRule('paragraph', {
    filter: ['p'],
    replacement: (content: string, node: HTMLInputElement, options: any) => {
      content = paragraphMarkdown(content, node, options.br); // CCC #1573, #1582
      if (node.parentElement?.nodeName === 'LI') {
        // CCC #1600: a later paragraph is a block of its own, so it does not merge into the one before
        return node.previousElementSibling ? `\n\n${content}\n\n` : content;
      }
      return `\n\n${content}\n\n`;
    },
  });
}

function orderedListItem(turndownService: _TurndownService) {
  const itemIndex = listItemIndexer(); // CCC #1747: one per conversion, each list's item numbers read once
  turndownService.addRule('orderedListItem', {
    filter: function (node: HTMLInputElement) {
      return node.nodeName === 'LI' && (node.getAttribute('data-type') !== 'taskItem' || node.parentNode.nodeName === 'OL'); // CCC #1799: a to-do in an ordered list too; the stock rule rescans the list per item
    },
    replacement: (content: string, node: HTMLInputElement, options: any) => {
      const parent = node.parentNode as HTMLElement;
      if (parent.nodeName !== 'OL' && parent.nodeName !== 'UL') {
        return content;
      }

      content = content
        .replace(/^\n+/, '')
        .replace(/\n+$/, '\n');
      content = withEmptyFirstParagraph(content, node); // CCC #1709: an empty first paragraph keeps the next block in the item

      let prefix: string;
      if (parent.nodeName === 'OL') {
        const start = parseInt(parent.getAttribute('start') || '1', 10);
        const index = itemIndex(parent, node); // CCC #1747
        prefix = `${start + index}. `;
      } else {
        prefix = `${options.bulletListMarker} `;
      }
      content = content.replace(/\n(?=[^\n])/g, '\n' + ' '.repeat(prefix.length)); // CCC #1550: under the marker's content column; CCC #1714: empty lines stay empty

      return (
        prefix +
        content +
        (node.nextSibling ? '\n' : '') // CCC #1714: ends the item's line; an empty line when the content ends in a newline
      );
    },
  });
}

function callout(turndownService: _TurndownService) {
  turndownService.addRule('callout', {
    filter: function (node: HTMLInputElement) {
      return (
        node.nodeName === 'DIV' && node.getAttribute('data-type') === 'callout'
      );
    },
    replacement: function (content: string, node: HTMLInputElement) {
      const calloutType = node.getAttribute('data-callout-type');
      return `\n\n:::${calloutType}\n${content.trim()}\n:::\n\n`;
    },
  });
}

function taskList(turndownService: _TurndownService) {
  turndownService.addRule('taskListItem', {
    filter: function (node: HTMLInputElement) {
      return (
        node.getAttribute('data-type') === 'taskItem' &&
        node.parentNode.nodeName === 'UL'
      );
    },
    replacement: function (content: string, node: HTMLInputElement) {
      const isChecked = node.getAttribute('data-checked') === 'true';
      const text = taskItemMarkdown(content, node); // CCC #145: keep links, code, marks, nested tasks; CCC #1600: an empty first paragraph

      const prefix = `- ${isChecked ? '[x]' : '[ ]'} `;

      return (
        prefix +
        text +
        (node.nextSibling && !/\n$/.test(text) ? '\n' : '')
      );
    },
  });
}

function preserveDetail(turndownService: _TurndownService) {
  turndownService.addRule('detailsSummary', detailsSummaryRule); // CCC #756: the summary is written by the rule below
  turndownService.addRule('preserveDetail', {
    filter: function (node: HTMLInputElement) {
      return node.nodeName === 'DETAILS';
    },
    replacement: function (content: string, node: HTMLInputElement) {
      const summary = summaryOf(node); // CCC #145: no selector query (keeps the jsdom alive)
      let detailSummary = '';

      if (summary) {
        detailSummary = `<summary>${summaryHtml(summary as HTMLElement)}</summary>`; // CCC #145: a node, no new JSDOM; CCC #1415: inline HTML from an allowlist
      }

      const detailsContent = detailsContentMarkdown(content); // CCC #756: the converted children, once

      return `\n<details>\n${detailSummary}\n\n${detailsContent}\n\n</details>\n`;
    },
  });
}

function mathInline(turndownService: _TurndownService) {
  turndownService.addRule('mathInline', {
    filter: function (node: HTMLInputElement) {
      return (
        node.nodeName === 'SPAN' &&
        node.getAttribute('data-type') === 'mathInline'
      );
    },
    escapeContent: () => false, // CCC #1589: mathInlineMarkdown escapes the formula as label text
    replacement: function (content: string, node: HTMLElement) {
      return mathInlineMarkdown(content, node); // CCC #1554: a token boundary where the reader needs one
    },
  } as _TurndownService.Rule); // CCC #1589: the stock Rule type omits escapeContent
}

function mathBlock(turndownService: _TurndownService) {
  turndownService.addRule('mathBlock', {
    filter: function (node: HTMLInputElement) {
      return (
        node.nodeName === 'DIV' &&
        node.getAttribute('data-type') === 'mathBlock'
      );
    },
    replacement: function (content: string, node: HTMLElement) {
      return `\n$$\n${mathBlockMarkdown(content, node)}\n$$\n`; // CCC #1445
    },
  });
}

function iframeEmbed(turndownService: _TurndownService) {
  turndownService.addRule('iframeEmbed', {
    filter: function (node: HTMLInputElement) {
      return node.nodeName === 'IFRAME';
    },
    replacement: function (_content: string, node: HTMLInputElement) {
      const src = node.getAttribute('src');
      return '[' + src + '](' + src + ')';
    },
  });
}

function image(turndownService: _TurndownService) {
  turndownService.addRule('image', {
    filter: 'img',
    replacement: function (_content: string, node: HTMLInputElement) {
      const src = node.getAttribute('src') || '';
      if (!src) return '';
      const alt = sanitizeMdLinkText(node.getAttribute('alt') || '');
      const title = node.getAttribute('title') || '';
      const titlePart = title ? ' "' + title.replace(/"/g, '\\"') + '"' : '';
      return '![' + alt + '](' + src + titlePart + ')';
    },
  });
}

function video(turndownService: _TurndownService) {
  turndownService.addRule('video', {
    filter: function (node: HTMLInputElement) {
      return node.tagName === 'VIDEO';
    },
    replacement: function (_content: string, node: HTMLInputElement) {
      const src = node.getAttribute('src') || '';
      const ariaLabel = node.getAttribute('aria-label');
      const name = sanitizeMdLinkText(
        ariaLabel || getBasename(src) || src,
      );
      return '[' + name + '](' + src + ')';
    },
  });
}
