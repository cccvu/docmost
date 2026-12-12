// #764: the feedback dialog's code loads on its first open and stays mounted; a failed load says so.
import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FeedbackEntry } from "./use-feedback-entry";
import { CHUNK_RELOAD_KEY } from "@/features/layout/lazy-with-reload";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const mounts = { count: 0 };

const entry = (opened: boolean): FeedbackEntry => ({
  visible: true,
  needsSignIn: false,
  onMenuChange: () => {},
  opened,
  open: () => {},
  close: () => {},
  restoreFocus: () => {},
});

async function load(fail = false) {
  vi.resetModules();
  vi.doMock("./feedback-modal", async () => {
    if (fail) throw new Error("chunk failed to load");
    const { useEffect } = await import("react");
    return {
      FeedbackModal: ({ entry }: { entry: FeedbackEntry }) => {
        useEffect(() => void (mounts.count += 1), []);
        return entry.opened ? <div role="dialog">the real dialog</div> : null;
      },
    };
  });
  return (await import("./feedback-modal-lazy")).FeedbackModal;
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
});

describe("FeedbackModal (lazy)", () => {
  it("loads nothing until the first open, then mounts the dialog once and keeps it mounted", async () => {
    const FeedbackModal = await load();
    const { rerender } = render(<MantineProvider><FeedbackModal entry={entry(false)} /></MantineProvider>);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mounts.count).toBe(0);
    rerender(<MantineProvider><FeedbackModal entry={entry(true)} /></MantineProvider>);
    expect(await screen.findByText("the real dialog")).toBeTruthy();
    rerender(<MantineProvider><FeedbackModal entry={entry(false)} /></MantineProvider>);
    rerender(<MantineProvider><FeedbackModal entry={entry(true)} /></MantineProvider>);
    expect(await screen.findByText("the real dialog")).toBeTruthy();
    expect(mounts.count).toBe(1); // never unmounted: the draft survives closing
  });

  it("a failed load that cannot reload (one reload a minute) opens a dialog that says so, instead of throwing", async () => {
    window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now())); // the window's reload was already spent
    const FeedbackModal = await load(true);
    render(<MantineProvider><FeedbackModal entry={entry(true)} /></MantineProvider>);
    expect(
      await screen.findByText("The feedback form could not be loaded. Reload the page and try again."),
    ).toBeTruthy();
  });

  it("the account menu mounts the lazy wrapper, not the dialog module (seam: top-menu.tsx)", () => {
    const src = readFileSync(resolve(__dirname, "../../components/layouts/global/top-menu.tsx"), "utf8");
    expect(src).toMatch(/import \{ FeedbackModal \} from "@\/features\/feedback\/feedback-modal-lazy";/);
    expect(src).not.toMatch(/from "@\/features\/feedback\/feedback-modal";/);
  });
});
