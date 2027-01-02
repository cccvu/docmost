// The "Import pages" dialog's code loads on its first open and stays mounted; a failed load says so.
import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CHUNK_RELOAD_KEY } from "@/features/layout/lazy-with-reload";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const mounts = { count: 0, loads: 0 };

async function load(fail = false) {
  vi.resetModules();
  vi.doMock("@/features/page/components/page-import-modal.tsx", async () => {
    mounts.loads += 1;
    if (fail) throw new Error("chunk failed to load");
    const { useEffect } = await import("react");
    function FakeImportModal({ open, spaceId }: { open: boolean; spaceId: string }) {
      useEffect(() => void (mounts.count += 1), []);
      return open ? <div role="dialog">the real dialog for {spaceId}</div> : null;
    }
    return { default: FakeImportModal };
  });
  return (await import("./page-import-modal-lazy")).PageImportModal;
}

beforeAll(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  mounts.count = 0;
  mounts.loads = 0;
});

describe("PageImportModal (lazy)", () => {
  it("loads nothing until the first open, then mounts the dialog once and keeps it mounted", async () => {
    const PageImportModal = await load();
    const ui = (open: boolean) => (
      <MantineProvider>
        <PageImportModal spaceId="s1" open={open} onClose={() => {}} />
      </MantineProvider>
    );
    const { rerender } = render(ui(false));
    await act(() => new Promise((r) => setTimeout(r, 20))); // a started import() would have run by now
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mounts.loads).toBe(0);
    expect(mounts.count).toBe(0);
    rerender(ui(true));
    expect(await screen.findByText("the real dialog for s1")).toBeTruthy();
    rerender(ui(false));
    expect(screen.queryByText("the real dialog for s1")).toBeNull();
    rerender(ui(true));
    expect(await screen.findByText("the real dialog for s1")).toBeTruthy();
    expect(mounts.count).toBe(1); // never unmounted: an import keeps running after the dialog closes
  });

  it("a failed load that cannot reload (one reload a minute) opens a dialog that says so, instead of throwing", async () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now())); // the window's reload was already spent
    const PageImportModal = await load(true);
    render(
      <MantineProvider>
        <PageImportModal spaceId="s1" open onClose={() => {}} />
      </MantineProvider>,
    );
    expect(
      await screen.findByText("The import dialog could not be loaded. Reload the page and try again."),
    ).toBeTruthy();
  });

  it("the space sidebar mounts the lazy wrapper, not the dialog module (seam: space-sidebar.tsx)", () => {
    const src = readFileSync(
      resolve(__dirname, "../../space/components/sidebar/space-sidebar.tsx"),
      "utf8",
    );
    expect(src).toMatch(
      /^import \{ PageImportModal \} from "@\/features\/editor-ux\/lazy\/page-import-modal-lazy";/m,
    );
    expect(src).not.toMatch(/^\s*import\s+(?!type\b)[^;]*?from\s+["'][^"']*\/page-import-modal(\.tsx)?["']/m);
  });
});
