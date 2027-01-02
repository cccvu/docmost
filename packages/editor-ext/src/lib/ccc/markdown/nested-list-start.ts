/**
 * CCC #1798 — a nested ordered list that starts at a number other than 1 stays a list in Markdown. Fork-owned.
 *
 * Only a list starting at 1 may interrupt a paragraph (CommonMark §5.2), so `7. b` right under an item's text reads back
 * as more of that text. Such a list is written after an empty `<!---->` line: a comment is an HTML block, which may
 * interrupt a paragraph and ends on its own line, so the list follows it and no blank line makes the outer list loose.
 *
 * Two places put the list right under paragraph text:
 *  - an item's last child directly after its first paragraph, where the stock list rule writes one newline;
 *  - a to-do's content `<div>`, where `taskItemMarkdown` drops the blank lines before a list.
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

/** An item's last child directly after its first paragraph, which wrote something. */
function endsItemUnderText(list: Element): boolean {
  const previous = list.previousElementSibling;
  return (
    list.parentElement?.nodeName === "LI" &&
    list.nextElementSibling === null &&
    previous?.nodeName === "P" &&
    previous.previousElementSibling === null &&
    !wroteNothing(previous)
  );
}

/**
 * In a to-do's content `<div>`, after any block but two whose blank line already stays: an empty first paragraph
 * (written as a comment, `taskItemMarkdown`) and a `<details>` toggle (the blank that ends its HTML block).
 */
function followsInToDo(list: Element): boolean {
  const body = list.parentElement;
  const item = body?.parentElement;
  const previous = list.previousElementSibling;
  if (body?.nodeName !== "DIV" || previous === null || previous.nodeName === "DETAILS") return false;
  if (item?.getAttribute("data-type") !== "taskItem" || item.parentElement?.nodeName !== "UL") return false;
  return !(previous.nodeName === "P" && previous.previousElementSibling === null && wroteNothing(previous));
}

const startsAtOne = (list: Element): boolean => parseInt(list.getAttribute("start") || "1", 10) === 1;

export function installNestedListStart(service: AddsRules): void {
  service.addRule("cccNestedListStart", {
    filter: (node) => node.nodeName === "OL" && !startsAtOne(node) && (endsItemUnderText(node) || followsInToDo(node)),
    replacement: (content, node) =>
      endsItemUnderText(node) ? `\n${EMPTY_COMMENT}\n${content}` : `\n\n${EMPTY_COMMENT}\n${content}\n\n`,
  });
}
