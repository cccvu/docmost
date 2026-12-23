// The slash menu listens for ArrowUp/ArrowDown/Enter on the whole document while it is mounted. With no matching
// command there is nothing to navigate, so those keys must reach the editor (caret movement, a new line) instead of
// being swallowed by preventDefault. Lives under editor-ux so the test is not a new file beside command-list.tsx.
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import type { SlashMenuGroupedItemsType } from "@/features/editor/components/slash-menu/types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/ee/hooks/use-feature", () => ({ useHasFeature: () => false }));

import CommandList from "@/features/editor/components/slash-menu/command-list";

// Mantine needs matchMedia + ResizeObserver in jsdom.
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
  // jsdom has no scrollIntoView; CommandList scrolls the selected row into view.
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(cleanup);

const oneItem: SlashMenuGroupedItemsType = {
  basic: [
    {
      title: "Text",
      description: "Just start typing with plain text.",
      searchTerms: [],
      icon: () => null,
      command: () => {},
    },
  ],
};

function mount(items: SlashMenuGroupedItemsType, command = vi.fn()) {
  render(
    <MantineProvider>
      <CommandList items={items} command={command} editor={null} range={null} />
    </MantineProvider>,
  );
  return command;
}

function press(key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    cancelable: true,
    bubbles: true,
  });
  document.dispatchEvent(event);
  return event;
}

describe("slash menu keyboard handling", () => {
  it.each(["ArrowDown", "ArrowUp", "Enter"])(
    "an empty list leaves %s to the editor (not defaultPrevented, no command run)",
    (key) => {
      const command = mount({});
      expect(press(key).defaultPrevented).toBe(false);
      expect(command).not.toHaveBeenCalled();
    },
  );

  it("a non-empty list still takes the navigation keys", () => {
    const command = mount(oneItem);
    expect(press("ArrowDown").defaultPrevented).toBe(true);
    expect(press("Enter").defaultPrevented).toBe(true);
    expect(command).toHaveBeenCalledTimes(1);
  });
});
