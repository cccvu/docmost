// CCC (fork-owned test). A comment the server refuses stays in its composer (page comment, reply, selection
// popup) so the author can shorten and resend it; it clears or closes only once posted.
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { forwardRef, useImperativeHandle, useRef } from "react";
import { MantineProvider } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createStore, Provider } from "jotai";
import { MemoryRouter } from "react-router-dom";

const postMock = vi.hoisted(() => vi.fn());
const notifyMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({
  default: { post: (...a: unknown[]) => postMock(...a) },
}));
vi.mock("@mantine/notifications", () => ({
  notifications: { show: notifyMock },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: "en-US" } }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/features/page/queries/page-query.ts", () => ({
  usePageQuery: () => ({
    data: { id: "page-1", permissions: { canEdit: true } },
  }),
}));
vi.mock("@/features/space/queries/space-query.ts", () => ({
  useGetSpaceBySlugQuery: () => ({ data: undefined }),
}));
vi.mock("@/features/comment/components/comment-list-item", () => ({
  default: () => null,
}));
// A textarea stands in for the Tiptap editor: same `onUpdate` / `onSave` / `clearContent` contract.
vi.mock("@/features/comment/components/comment-editor", () => ({
  default: forwardRef(function FakeEditor(
    { onUpdate, onSave, placeholder }: any,
    ref,
  ) {
    const el = useRef<HTMLTextAreaElement>(null);
    useImperativeHandle(ref, () => ({
      clearContent: () => {
        el.current.value = "";
        onUpdate("");
      },
    }));
    return (
      <textarea
        ref={el}
        aria-label={placeholder ?? "Reply"}
        onChange={(e) => onUpdate(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && onSave()}
      />
    );
  }),
}));
vi.mock("@docmost/editor-ext", () => ({ isEditorReady: () => false }));

import CommentListWithTabs, {
  useCommentDraft,
} from "./comment-list-with-tabs";
import CommentDialog from "./comment-dialog";
import {
  readOnlyCommentDataAtom,
  showCommentPopupAtom,
  showReadOnlyCommentPopupAtom,
} from "@/features/comment/atoms/comment-atom";
import { currentUserAtom } from "@/features/user/atoms/current-user-atom.ts";

const TOO_LONG = "This comment is too long to save. Shorten it and try again.";
const REFUSAL = {
  response: {
    status: 413,
    data: { message: "Comment is too large", code: "comment_too_large" },
  },
};
const THREAD = {
  id: "c-1",
  pageId: "page-1",
  parentCommentId: null,
  creator: { id: "u-1", name: "Ada" },
};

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

let createResult: () => Promise<unknown>;

beforeEach(() => {
  notifyMock.mockReset();
  postMock.mockReset();
  postMock.mockImplementation(async (url: string) => {
    if (url === "/comments") {
      return { data: { items: [THREAD], meta: { hasNextPage: false } } };
    }
    if (url === "/comments/create") return createResult();
    throw new Error(`unexpected POST ${url}`);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const refuse = () => Promise.reject(REFUSAL);
const accept = async () => ({ data: { id: "c-2", pageId: "page-1" } });

function renderWith(ui: React.ReactElement, store = createStore()) {
  store.set(currentUserAtom, {
    user: { id: "u-1", name: "Ada" },
    workspace: { id: "w-1" },
  } as never);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Provider store={store}>
        <MantineProvider env="test">
          <MemoryRouter>{ui}</MemoryRouter>
        </MantineProvider>
      </Provider>
    </QueryClientProvider>,
  );
  return store;
}

const type = (box: HTMLElement, value: string) =>
  fireEvent.change(box, { target: { value } });
const send = (box: HTMLElement) => fireEvent.keyDown(box, { key: "Enter" });
const created = () =>
  postMock.mock.calls.filter(([url]) => url === "/comments/create");

describe.each([
  ["page comment", "Add a comment..."],
  ["reply", "Reply"],
])("%s composer", (_name, label) => {
  async function composer() {
    renderWith(<CommentListWithTabs />);
    return (await screen.findByRole("textbox", {
      name: label,
    })) as HTMLTextAreaElement;
  }

  it("keeps the draft when the save is refused, and it can be resent", async () => {
    createResult = refuse;
    const box = await composer();
    type(box, "long text");
    send(box);

    await waitFor(() =>
      expect(notifyMock).toHaveBeenCalledWith({
        message: TOO_LONG,
        color: "red",
      }),
    );
    await act(async () => {});
    expect(box.value).toBe("long text");

    createResult = accept;
    send(box);
    await waitFor(() => expect(box.value).toBe(""));
    expect(created()).toHaveLength(2);
    expect(created()[1][1]).toMatchObject({ content: '"long text"' });
  });

  it("sends once while a save is pending, and keeps text typed meanwhile", async () => {
    let finish: () => void;
    createResult = () =>
      new Promise((resolve) => {
        finish = () => resolve({ data: { id: "c-2", pageId: "page-1" } });
      });
    const box = await composer();
    type(box, "first");
    send(box);
    send(box);
    await waitFor(() => expect(created()).toHaveLength(1));

    type(box, "first and more");
    await act(async () => finish());

    expect(created()).toHaveLength(1);
    expect(box.value).toBe("first and more");
  });
});

describe("composer draft", () => {
  it("a rejected save keeps the draft and leaves the composer usable", async () => {
    const onSave = vi
      .fn()
      .mockRejectedValueOnce(new Error("rejected"))
      .mockResolvedValue(true);
    const clearContent = vi.fn();
    const { result } = renderHook(() => useCommentDraft(null, onSave));
    result.current.editorRef.current = { clearContent };
    result.current.setDraft("draft");

    await expect(result.current.handleSave()).rejects.toThrow("rejected");
    expect(clearContent).not.toHaveBeenCalled();

    await result.current.handleSave();
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith(null, "draft");
    expect(clearContent).toHaveBeenCalledTimes(1);
  });
});

describe("selection comment popup", () => {
  function popup(readOnly: boolean) {
    const store = createStore();
    store.set(showCommentPopupAtom, true);
    store.set(showReadOnlyCommentPopupAtom, true);
    // Typed read-only without strictNullChecks, hence the casts here and in the dialog.
    store.set(readOnlyCommentDataAtom as any, {
      selectedText: "quoted",
      yjsSelection: { anchor: 1, head: 2 },
    });
    renderWith(
      <CommentDialog editor={null} pageId="page-1" readOnly={readOnly} />,
      store,
    );
    const box = screen.getByRole("textbox", {
      name: "Write a comment",
    }) as HTMLTextAreaElement;
    type(box, "long text");
    return store;
  }
  const save = () =>
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

  it.each([
    ["editor", false, showCommentPopupAtom],
    ["read-only", true, showReadOnlyCommentPopupAtom],
  ])(
    "%s: stays open on a refused save, closes once posted",
    async (_n, readOnly, openAtom) => {
      createResult = refuse;
      const store = popup(readOnly);
      save();

      await waitFor(() =>
        expect(notifyMock).toHaveBeenCalledWith({
          message: TOO_LONG,
          color: "red",
        }),
      );
      await act(async () => {});
      expect(store.get(openAtom)).toBe(true);
      expect(store.get(readOnlyCommentDataAtom)).not.toBeNull();

      createResult = accept;
      save();
      await waitFor(() => expect(store.get(openAtom)).toBe(false));
      expect(created()[1][1]).toMatchObject({ content: '"long text"' });
    },
  );
});
