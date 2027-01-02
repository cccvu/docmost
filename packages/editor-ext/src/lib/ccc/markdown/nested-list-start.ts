/**
 * CCC #1798 — a nested ordered list that starts at a number other than 1 stays a list in Markdown. Fork-owned.
 *
 * Only a list starting at 1 may interrupt a paragraph (CommonMark §5.2), so `7. b` right under a line of text reads back
 * as more of that text. Such a list is written after an empty `<!---->` line: a comment is an HTML block, which may
 * interrupt a paragraph and ends on its own line, so the list follows it and no blank line makes the outer list loose.
 *
 * Two places put the list right under text:
 *  - an item's last child directly after its first paragraph, an image or a video, where one newline comes before it;
 *  - a to-do's content column, where `taskItemMarkdown` drops the blank lines before a list, also inside a callout or a
 *    toggle (neither indents its lines).
 * Everything else keeps the stock rule's output.
 */
import { wroteNothing } from "./paragraph-markdown";
import { EMPTY_COMMENT } from "./task-item";

interface NestedListRule {
  filter(node: Element): boolean;
  replacement(content: string, node: Element): string;
}

interface AddsRules {
  addRule(key: string, rule: NestedListRule): unknown;
}

/**
 * Blocks a list of any start may follow on the next line (`<details>` keeps its blank line instead). An ordered list is
 * not one: the two would merge. Neither is an unknown block: a comment it did not need changes nothing.
 */
const ENDS_ITSELF = /^(?:H[1-6]|PRE|BLOCKQUOTE|HR|UL|TABLE|DETAILS)$/;
const ENDS_ITSELF_DIV = /^(?:callout|mathBlock)$/;

/** Such a block that was written: Turndown writes a blank one (`isBlank`, an empty heading or formula) as nothing. */
function endsItself(block: Element): boolean {
  if ((block as Element & { isBlank?: boolean }).isBlank) return false;
  if (block.nodeName === "DIV") return ENDS_ITSELF_DIV.test(block.getAttribute("data-type") ?? "");
  return ENDS_ITSELF.test(block.nodeName);
}

/** An item's last child directly after what is written with no newline after it. */
function endsItemUnderText(list: Element): boolean {
  const previous = list.previousElementSibling;
  if (list.parentElement?.nodeName !== "LI" || list.nextElementSibling !== null || previous === null) return false;
  if (previous.nodeName === "IMG" || previous.nodeName === "VIDEO") return true;
  return previous.nodeName === "P" && previous.previousElementSibling === null && !wroteNothing(previous);
}

/** Whether only wrappers that indent nothing (`<div>`, `<details>`) stand between the list and a to-do in a `<ul>`. */
function inToDoColumn(list: Element): boolean {
  for (let el = list.parentElement; el?.nodeName === "DIV" || el?.nodeName === "DETAILS"; el = el.parentElement) {
    const item = el.parentElement;
    if (item?.getAttribute("data-type") === "taskItem" && item.parentElement?.nodeName === "UL") return true;
  }
  return false;
}

/** In a to-do's column, after any block but one whose end already separates the list. */
function followsInToDo(list: Element): boolean {
  const previous = list.previousElementSibling;
  if (previous === null || endsItself(previous)) return false;
  // An empty first paragraph is a comment line of its own (`taskItemMarkdown`), and its blank line stays.
  if (previous.nodeName === "P" && previous.previousElementSibling === null && wroteNothing(previous)) return false;
  return inToDoColumn(list);
}

const startsAtOne = (list: Element): boolean => parseInt(list.getAttribute("start") || "1", 10) === 1;

export function installNestedListStart(service: AddsRules): void {
  service.addRule("cccNestedListStart", {
    filter: (node) => node.nodeName === "OL" && !startsAtOne(node) && (endsItemUnderText(node) || followsInToDo(node)),
    replacement: (content, node) =>
      endsItemUnderText(node) ? `\n${EMPTY_COMMENT}\n${content}` : `\n\n${EMPTY_COMMENT}\n${content}\n\n`,
  });
}
