// The access options are disabled and read "Saving…" while an access change is in flight; the trigger stays usable.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

import { GeneralAccessSelect } from "@/ee/page-permission/components/general-access-select";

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
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(cleanup);

async function openMenu(value: "open" | "restricted", busy: boolean) {
  const onChange = vi.fn();
  render(
    <MantineProvider>
      <GeneralAccessSelect value={value} onChange={onChange} busy={busy} />
    </MantineProvider>,
  );
  const trigger = screen.getByTestId(
    "general-access-select",
  ) as HTMLButtonElement;
  fireEvent.click(trigger);
  const items = (await screen.findAllByRole("menuitem")) as HTMLButtonElement[];
  expect(items).toHaveLength(2);
  return { onChange, trigger, open: items[0], restricted: items[1] };
}

describe.each([
  { value: "open" as const, pick: "restricted" as const },
  { value: "restricted" as const, pick: "open" as const },
])("GeneralAccessSelect on a page that is $value", ({ value, pick }) => {
  it("disables the options and sends nothing while a change is in flight", async () => {
    const menu = await openMenu(value, true);
    expect(menu.trigger.disabled).toBe(false);
    expect(menu.open.disabled).toBe(true);
    expect(menu.restricted.disabled).toBe(true);
    expect(menu.open.textContent).toContain("Saving…");
    expect(menu.restricted.textContent).toContain("Saving…");
    fireEvent.click(menu[pick]);
    expect(menu.onChange).not.toHaveBeenCalled();
  });

  it(`enables the options and sends "${pick}" when nothing is in flight`, async () => {
    const menu = await openMenu(value, false);
    expect(menu.open.disabled).toBe(false);
    expect(menu.restricted.disabled).toBe(false);
    expect(screen.queryByText("Saving…")).toBeNull();
    fireEvent.click(menu[pick]);
    expect(menu.onChange).toHaveBeenCalledTimes(1);
    expect(menu.onChange).toHaveBeenCalledWith(pick);
  });
});
