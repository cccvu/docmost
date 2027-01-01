// CCC (fork-owned test). The trash preview shows a notice, not an empty editor, when the list left a very large
// page's content out.
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";

vi.mock("@/features/editor/readonly-page-editor.tsx", () => ({
  default: () => <div data-testid="preview-editor" />,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

import TrashPageContentModal from "./trash-page-content-modal";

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

function renderModal(contentOmitted: boolean) {
  render(
    <MantineProvider env="test">
      <TrashPageContentModal
        opened={true}
        onClose={() => {}}
        pageTitle="Old page"
        pageContent={null}
        contentOmitted={contentOmitted}
      />
    </MantineProvider>,
  );
}

describe("TrashPageContentModal", () => {
  it("omitted content: the notice, no editor", () => {
    renderModal(true);

    expect(screen.getByText("Preview unavailable")).toBeTruthy();
    expect(
      screen.getByText(
        "This page is too large to preview. Restore it to view its contents.",
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId("preview-editor")).toBeNull();
  });

  it("content present: the editor", () => {
    renderModal(false);

    expect(screen.getByTestId("preview-editor")).toBeTruthy();
    expect(screen.queryByText("Preview unavailable")).toBeNull();
  });
});
