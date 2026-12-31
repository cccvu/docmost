/**
 * CCC #1710 — a Markdown list as HTML, one list per run of same-kind items. Fork-owned; called by the `list` renderer
 * in markdown/utils/marked.utils.ts.
 *
 * A task list holds only task items and a bullet or ordered list only plain items, so a list mixing the two would
 * otherwise make each plain item an empty to-do (or each task item an empty numbered item). Each maximal run of task
 * items is a task list, ordered or not (a task list has no ordered form); each run of plain items is a `<ul>`, or an
 * `<ol>` numbered from its first item's place in the list. A list of one kind is one list; a numbered to-do list is a
 * task list without numbers.
 */
import type { Tokens } from "marked";

export function renderListRuns(
  { ordered, start, items }: Pick<Tokens.List, "ordered" | "start" | "items">,
  renderItem: (item: Tokens.ListItem) => string,
): string {
  const first = start === "" ? 1 : start;
  let html = "";
  for (let i = 0; i < items.length; ) {
    const task = items[i].task;
    let body = "";
    let j = i;
    for (; j < items.length && items[j].task === task; j++) body += renderItem(items[j]);
    if (task) {
      html += `<ul data-type="taskList">\n${body}</ul>\n`;
    } else if (ordered) {
      const n = first + i;
      html += `<ol${n !== 1 ? ` start="${n}"` : ""}>\n${body}</ol>\n`;
    } else {
      html += `<ul>\n${body}</ul>\n`;
    }
    i = j;
  }
  return html;
}
