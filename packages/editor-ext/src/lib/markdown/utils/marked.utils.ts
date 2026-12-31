import { marked } from "marked";
import { calloutExtension } from "./callout.marked";
import { mathBlockExtension } from "./math-block.marked";
import { mathInlineExtension } from "./math-inline.marked";
import { highlightExtension } from "../../ccc/markdown/highlight.marked"; // CCC #145
import { blockStartBounds } from "../../ccc/markdown/block-starts"; // CCC #1551
import { renderListRuns } from "../../ccc/markdown/list-runs"; // CCC #1710

marked.use({
  renderer: {
    list(token) {
      // CCC #1710: a list holds one kind of item, so each run of task or plain items is its own list
      return renderListRuns(token, (item) => this.listitem(item));
    },
    listitem({ tokens, task: isTask, checked: isChecked }) {
      const text = this.parser.parse(tokens);
      if (!isTask) {
        return `<li>${text}</li>\n`;
      }
      const checkedAttr = isChecked
        ? 'data-checked="true"'
        : 'data-checked="false"';
      // CCC #1550: TaskItem reads its content from the first <div>, so a block's own <div> must not be first
      return `<li data-type="taskItem" ${checkedAttr}><div>${text}</div></li>\n`;
    },
  },
});

marked.use({
  extensions: [calloutExtension, mathBlockExtension, mathInlineExtension, highlightExtension], // CCC #145: ==highlight==
});
marked.use(blockStartBounds); // CCC #1551: a block cut never rescans the paragraph ahead of it

marked.setOptions({ breaks: true });

export function markdownToHtml(
  markdownInput: string,
): string | Promise<string> {
  const YAML_FONT_MATTER_REGEX = /^\s*---[\s\S]*?---\s*/;

  const markdown = markdownInput
    .replace(YAML_FONT_MATTER_REGEX, "")
    .trimStart();

  return marked.parse(markdown).toString();
}
