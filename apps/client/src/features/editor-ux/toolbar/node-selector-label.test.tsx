// #756: the bubble menu's block-type trigger shows the current block type ("Heading 4", "Text", …). Its
// accessible name must start with that visible text (WCAG 2.5.3 Label in Name) and still say what the
// control does, so a screen reader hears the current type as well as the action.
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { NodeSelector } from "@/features/editor/components/bubble-menu/node-selector";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_m, name: string) =>
        String(vars?.[name] ?? ""),
      ),
  }),
}));

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
});

let editor: Editor | undefined;
afterEach(() => {
  cleanup();
  editor?.destroy();
  editor = undefined;
});

function renderSelector(content: string) {
  editor = new Editor({ extensions: [StarterKit], content });
  editor.commands.setTextSelection(2);
  render(
    <MantineProvider env="test">
      <NodeSelector
        editor={editor as never}
        isOpen={false}
        setIsOpen={() => {}}
      />
    </MantineProvider>,
  );
  return screen.getByRole("button", { name: /Turn into/ });
}

describe("NodeSelector trigger name (#756)", () => {
  it.each([
    ["<h4>title</h4>", "Heading 4"],
    ["<h2>title</h2>", "Heading 2"],
    ["<p>text</p>", "Text"],
  ])("%s: the name starts with the visible label %s", (content, label) => {
    const trigger = renderSelector(content);
    expect(trigger.textContent).toBe(label);
    expect(trigger.getAttribute("aria-label")).toBe(`${label}, Turn into`);
  });
});
