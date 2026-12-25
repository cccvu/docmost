import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { Provider, createStore } from "jotai";
import { AxiosError, AxiosHeaders } from "axios";

const updateUser = vi.fn();
const preloadDateFnsLocale = vi.fn();
const changeAppLanguage = vi.fn();
const notificationsShow = vi.fn();

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock("../services/user-service", () => ({
  updateUser: (...a: unknown[]) => updateUser(...a),
}));
vi.mock("@/lib/date-locale.ts", () => ({
  preloadDateFnsLocale: (...a: unknown[]) => preloadDateFnsLocale(...a),
  changeAppLanguage: (...a: unknown[]) => changeAppLanguage(...a),
}));
vi.mock("@mantine/notifications", () => ({
  notifications: { show: (...a: unknown[]) => notificationsShow(...a) },
}));

import AccountLanguage from "./account-language";
import { currentUserAtom } from "../atoms/current-user-atom";

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
  // Mantine's combobox / scroll area need these in jsdom.
  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  Element.prototype.scrollIntoView ??= () => {};
});

const user = { id: "u1", locale: "en-US" } as never;
const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

beforeEach(() => {
  updateUser.mockReset();
  preloadDateFnsLocale.mockReset().mockResolvedValue(undefined);
  changeAppLanguage.mockReset().mockResolvedValue(undefined);
  notificationsShow.mockReset();
});
afterEach(cleanup);

function renderSwitcher() {
  const store = createStore();
  store.set(currentUserAtom, { user, workspace: {} } as never);
  render(
    <MantineProvider env="test">
      <Provider store={store}>
        <AccountLanguage />
      </Provider>
    </MantineProvider>,
  );
  return screen.getByRole("combobox", { name: "Select language" }) as HTMLInputElement;
}

// Focus the input like a user would, open the list and pick an option.
async function choose(input: HTMLInputElement, label: string) {
  await act(async () => {
    input.focus();
    fireEvent.click(input);
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("option", { name: label }));
  });
}

describe("AccountLanguage", () => {
  it("starts the locale preload before the save resolves, then switches the language after the preload", async () => {
    const save = deferred<unknown>();
    const preload = deferred<void>();
    const order: string[] = [];
    updateUser.mockReturnValue(save.promise);
    preloadDateFnsLocale.mockImplementation(() => preload.promise.then(() => order.push("preload")));
    changeAppLanguage.mockImplementation(async () => {
      order.push("switch");
    });
    const input = renderSwitcher();

    await choose(input, "Deutsch (German)");
    expect(updateUser).toHaveBeenCalledWith({ locale: "de-DE" });
    expect(preloadDateFnsLocale).toHaveBeenCalledWith("de-DE");
    expect(changeAppLanguage).not.toHaveBeenCalled();

    await act(async () => save.resolve({ id: "u1", locale: "de-DE" }));
    // The save alone is not enough: the switch waits for the preload.
    expect(changeAppLanguage).not.toHaveBeenCalled();

    await act(async () => preload.resolve());
    expect(changeAppLanguage).toHaveBeenCalledWith("de-DE");
    expect(order).toEqual(["preload", "switch"]);
    expect(input.value).toBe("Deutsch (German)");
  });

  it("ignores a second change while one is saving", async () => {
    const save = deferred<unknown>();
    updateUser.mockReturnValue(save.promise);
    const input = renderSwitcher();

    await choose(input, "Deutsch (German)");
    await choose(input, "Français (French)");
    expect(updateUser).toHaveBeenCalledTimes(1);
    expect(updateUser).toHaveBeenCalledWith({ locale: "de-DE" });

    await act(async () => save.resolve({ id: "u1", locale: "de-DE" }));
    // Done saving: a new change is accepted again.
    updateUser.mockResolvedValue({ id: "u1", locale: "fr-FR" });
    await choose(input, "Français (French)");
    expect(updateUser).toHaveBeenCalledTimes(2);
  });

  it("keeps focus on the select input (not <body>) and does not disable it while saving", async () => {
    const save = deferred<unknown>();
    updateUser.mockReturnValue(save.promise);
    const input = renderSwitcher();

    await choose(input, "Deutsch (German)");
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole("status", { name: "Saving…" })).toBeTruthy();
    expect(input.getAttribute("aria-busy")).toBe("true");

    await act(async () => save.resolve({ id: "u1", locale: "de-DE" }));
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole("status", { name: "Saving…" })).toBeNull();
    expect(input.getAttribute("aria-busy")).toBe("false");
  });

  it("on a failed save keeps the old value, notifies, and leaves no unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const save = deferred<unknown>();
      const preload = deferred<void>();
      updateUser.mockReturnValue(save.promise);
      preloadDateFnsLocale.mockReturnValue(preload.promise);
      const input = renderSwitcher();
      vi.spyOn(console, "log").mockImplementation(() => {});

      await choose(input, "Deutsch (German)");
      await act(async () => save.reject(new Error("boom")));
      await act(async () => preload.resolve());
      await new Promise((r) => setTimeout(r, 0));

      expect(input.value).toBe("English (US)");
      expect(changeAppLanguage).not.toHaveBeenCalled();
      expect(notificationsShow).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Failed to update data", color: "red" }),
      );
      expect(unhandled).not.toHaveBeenCalled();

      // The busy flag was released: a retry goes through.
      updateUser.mockResolvedValue({ id: "u1", locale: "de-DE" });
      preloadDateFnsLocale.mockResolvedValue(undefined);
      await choose(input, "Deutsch (German)");
      expect(updateUser).toHaveBeenCalledTimes(2);
    } finally {
      process.off("unhandledRejection", unhandled);
      vi.restoreAllMocks();
    }
  });
  it("a 504 on the save says it may have been saved, and keeps the old value", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = { status: 504, statusText: "", headers: {}, config: { headers: new AxiosHeaders() }, data: "" };
      updateUser.mockRejectedValue(
        new AxiosError("Gateway Timeout", "ERR_BAD_RESPONSE", undefined, undefined, response as never),
      );
      const input = renderSwitcher();

      await choose(input, "Deutsch (German)");

      expect(input.value).toBe("English (US)");
      expect(changeAppLanguage).not.toHaveBeenCalled();
      expect(notificationsShow).toHaveBeenCalledTimes(1);
      expect(notificationsShow).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Couldn't confirm the language was saved. Reload the page to check.",
        }),
      );
    } finally {
      log.mockRestore();
    }
  });

  it("a switch that rejects after a good save keeps the saved value and says to reload", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      updateUser.mockResolvedValue({ id: "u1", locale: "de-DE" });
      changeAppLanguage.mockRejectedValue(new Error("switch failed"));
      const input = renderSwitcher();

      await choose(input, "Deutsch (German)");

      expect(changeAppLanguage).toHaveBeenCalledWith("de-DE");
      expect(input.value).toBe("Deutsch (German)");
      expect(notificationsShow).toHaveBeenCalledTimes(1);
      expect(notificationsShow).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Language saved. Reload the page to apply it." }),
      );
      expect(screen.queryByRole("status", { name: "Saving…" })).toBeNull();

      // The busy flag was released.
      changeAppLanguage.mockResolvedValue(undefined);
      updateUser.mockResolvedValue({ id: "u1", locale: "fr-FR" });
      await choose(input, "Français (French)");
      expect(updateUser).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });
});
