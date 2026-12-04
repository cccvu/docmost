// #407 follow-up: the code block view (language picker, mermaid source visibility) follows the editor's editable state. Pages open in
// Read mode and switch with `editor.setEditable()`, which re-renders no ReactNodeView, so a picker that
// read `editor.isEditable` at render time stayed disabled after switching to Edit until something inside
// that block changed. The view reads it through @tiptap/react's useEditorState, which sees setEditable
// from 3.29 (wiki-v2 #968 retired the fork's own hook). Rendered for real: a minimal Tiptap editor (the
// mainExtensions barrel throws under jsdom) with CustomCodeBlock({ view: CodeBlockView }) inside EditorContent.
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { useEffect } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { Editor, EditorContent, useEditor } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import { CustomCodeBlock } from "@docmost/editor-ext";
import { lowlight } from "@/features/editor-ux/code-highlight/lowlight";
import CodeBlockView from "@/features/editor/components/code-block/code-block-view";

// The diagram renderer (mermaid) is not under test; only the source <pre>'s visibility is.
vi.mock("@/features/editor/components/code-block/mermaid-view.tsx", () => ({
  default: () => null,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// Mantine's Select (Combobox/Popover) needs matchMedia + ResizeObserver in jsdom.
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
  if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(cleanup);

const codeDoc = (language: string) => ({
  type: "doc",
  content: [
    {
      type: "codeBlock",
      attrs: { language },
      content: [{ type: "text", text: "graph TD; A-->B" }],
    },
  ],
});

// Mounts the editor in Read mode (as pages open) and returns it with a DOM query that first lets the
// node view's portal render.
async function mount(language: string, editable: boolean) {
  let editor: Editor | null = null;
  function Harness() {
    const e = useEditor({
      extensions: [
        StarterKit.configure({ codeBlock: false }),
        // As in extensions.ts: editor-ext wraps the view in ReactNodeViewRenderer.
        CustomCodeBlock.configure({ view: CodeBlockView, lowlight }),
      ],
      content: codeDoc(language),
      editable,
      immediatelyRender: true,
    });
    // Captured in an effect, not during render (react-hooks/globals); render() runs effects inside act().
    useEffect(() => {
      editor = e;
    }, [e]);
    return (
      <MantineProvider>
        <EditorContent editor={e} />
      </MantineProvider>
    );
  }
  const { container } = render(<Harness />);
  const query = async <T extends Element>(selector: string) => {
    await act(async () => {});
    const el = container.querySelector<T>(selector);
    expect(el).not.toBeNull();
    return el!;
  };
  await query(".codeBlock");
  return { editor: editor! as Editor, query };
}

describe("CodeBlockView follows setEditable (#407 follow-up)", () => {
  it("language picker: enabled after setEditable(true), disabled after setEditable(false), block untouched", async () => {
    const { editor, query } = await mount("javascript", false);
    const picker = () => query<HTMLInputElement>(".codeBlock input");

    expect((await picker()).disabled).toBe(true);
    const before = editor.getJSON();

    await act(async () => editor.setEditable(true));
    expect((await picker()).disabled).toBe(false);

    await act(async () => editor.setEditable(false));
    expect((await picker()).disabled).toBe(true);

    // Nothing inside the block changed: only the editable flag drove the re-render.
    expect(editor.getJSON()).toEqual(before);
    editor.destroy();
  });

  it("mermaid source: a selected block's source hides on setEditable(false), shows again on setEditable(true)", async () => {
    const { editor, query } = await mount("mermaid", true);
    const pre = () => query<HTMLPreElement>(".codeBlock pre");

    // Selected while editable: the source is shown.
    await act(async () => editor.commands.setTextSelection(3));
    expect((await pre()).hidden).toBe(false);

    await act(async () => editor.setEditable(false));
    expect((await pre()).hidden).toBe(true);

    await act(async () => editor.setEditable(true));
    expect((await pre()).hidden).toBe(false);
    editor.destroy();
  });
});

// #715: the picker shows the block's own language before (or without) the grammar load, names itself,
// follows attribute changes that do not come from the picker (undo, a collaborator), and the icon-only
// Copy button has a name. The grammars are never loaded here, so the registry stays empty throughout.
describe("CodeBlockView picker and copy button (#715)", () => {
  it("shows the block's language before the grammars load", async () => {
    const { editor, query } = await mount("python", true);
    expect((await query<HTMLInputElement>(".codeBlock input")).value).toBe(
      "python",
    );
    editor.destroy();
  });

  it("the picker and the Copy button have accessible names", async () => {
    const { editor, query } = await mount("python", true);
    const picker = await query<HTMLInputElement>(".codeBlock input");
    expect(picker.getAttribute("aria-label")).toBe("Language");
    const copy = await query<HTMLButtonElement>(".codeBlock button");
    expect(copy.getAttribute("aria-label")).toBe("Copy");
    editor.destroy();
  });

  it("follows a language change made outside the picker, and its undo", async () => {
    const { editor, query } = await mount("python", true);
    const picker = () => query<HTMLInputElement>(".codeBlock input");

    await act(async () =>
      editor.commands.updateAttributes("codeBlock", { language: "javascript" }),
    );
    expect((await picker()).value).toBe("javascript");

    await act(async () => editor.commands.undo());
    expect((await picker()).value).toBe("python");
    editor.destroy();
  });
});
