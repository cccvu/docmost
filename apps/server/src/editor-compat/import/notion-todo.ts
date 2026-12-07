/**
 * wiki-v2 issue 1053 — Notion to-do lists keep their nesting, their own checked state, their inline formatting and
 * the blocks nested under them (import-formatter.ts `notionFormatter` delegates here; port upstream changes of its
 * to-do loop here).
 *
 * Fork-owned; runs in the converter child (no Nest, no logging). Upstream flattened every nested item into a sibling
 * (`find('li')` is a descendant search), marked a parent checked when any descendant box was checked, kept only the
 * item's plain text and dropped everything under `div.indented`.
 *
 * Lists convert innermost first, over their direct items only, so a nested list is already a task list when its parent
 * item is built. Each item takes its OWN checkbox, keeps the span's inner HTML, and moves every other direct child
 * into the item's container `<div>` (`div.indented` is unwrapped). The container stays the first `<div>` of the item:
 * TaskItem's `parseHTML` reads its content from `querySelector('div')`. No list is merged with another, and a second
 * pass finds no `ul.to-do-list` left, so the zip path (which normalizes twice) is unchanged by it.
 */
import type { Cheerio, CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';

const TEXT_SPAN = 'span.to-do-children-unchecked, span.to-do-children-checked';

export function convertNotionTodoLists($: CheerioAPI, $root: Cheerio<AnyNode>): void {
  $root
    .find('ul.to-do-list')
    .get()
    .reverse()
    .forEach((list) => {
      const $old = $(list);
      const $new = $('<ul>').attr('data-type', 'taskList');
      $old.children('li').each((_, li) => {
        const $li = $(li);
        const isChecked = $li.children('.checkbox').first().hasClass('checkbox-on');
        const $span = $li.children(TEXT_SPAN).first();
        const $taskItem = $('<li>')
          .attr('data-type', 'taskItem')
          .attr('data-checked', String(isChecked));
        const $label = $('<label>');
        const $input = $('<input>').attr('type', 'checkbox');
        if (isChecked) $input.attr('checked', '');
        $label.append($input, $('<span>'));
        const $text = $('<p>').append($span.contents());
        const $container = $('<div>').append($text);
        $li.children().each((__, child) => {
          const $child = $(child);
          if ($child.is('.checkbox') || child === $span[0]) return;
          if ($child.is('div.indented')) $container.append($child.contents());
          else $container.append($child);
        });
        $taskItem.append($label, $container);
        $new.append($taskItem);
      });
      $old.replaceWith($new);
    });
}
