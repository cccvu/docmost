import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import type { ComponentProps } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// cccvu/wiki-v2#781 — the notice an editor shows once the server refused one of its collab frames.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// #536: the trash check before the demoted notice has its own test (demoted-page-check.test.tsx); here it passes
const demotedNoticeShown = vi.hoisted(() => ({ fn: (demoted: boolean, _slugId?: string) => demoted }));
vi.mock("./demoted-page-check", () => ({
  useDemotedNoticeShown: (demoted: boolean, slugId?: string) =>
    demotedNoticeShown.fn(demoted, slugId),
}));

import {
  CollabPageNotices,
  CollabRefusalNotice,
} from "./collab-refusal-notice";
import { initialCollabAccess, nextCollabAccess } from "./collab-access";
import { COLLAB_LOCAL_COPY_RULE } from "./collab-refusal-cause";
import type { CollabAccessState, CollabRefusalKind } from "./collab-access";

beforeAll(() => {
  // Mantine's Modal needs matchMedia + ResizeObserver in jsdom.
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
  } as unknown as typeof ResizeObserver;
});

type NoticeProps = Omit<
  ComponentProps<typeof CollabRefusalNotice>,
  "clearLocalCopy" | "reload"
>;

function setup(
  clearLocalCopy: () => Promise<void> = async () => {},
  // #827: a refusal kind; `true`/`false` (the #781-lineage cases) mean too-big / generic
  kind: CollabRefusalKind | boolean = "generic",
  props: NoticeProps = {},
) {
  const calls: string[] = [];
  const clear = vi.fn(async () => {
    calls.push("clear");
    await clearLocalCopy();
  });
  const reload = vi.fn(() => calls.push("reload"));
  const view = (next: NoticeProps) => (
    <MantineProvider>
      <CollabRefusalNotice
        clearLocalCopy={clear}
        reload={reload}
        kind={kind === true ? "too-big" : kind === false ? "generic" : kind}
        {...next}
      />
    </MantineProvider>
  );
  const { rerender, unmount } = render(view(props));
  return {
    calls,
    clear,
    reload,
    unmount,
    rerender: (next: NoticeProps) => rerender(view(next)),
  };
}

const discardButton = () =>
  screen.getByRole("button", { name: "Discard this browser's copy" });

describe("CollabRefusalNotice", () => {
  it("is an alert that takes focus, so keyboard and screen-reader users reach it", () => {
    setup();
    const alert = screen.getByRole("alert");
    // the default (generic) cause says editing is paused, never that changes were lost (#781)
    expect(alert).toHaveProperty(
      "textContent",
      expect.stringContaining("Editing is paused on this page"),
    );
    expect(alert.textContent).not.toContain("Your latest changes were not saved");
    expect(alert.textContent).not.toContain("not saved");
    expect(document.activeElement).toBe(alert);
  });

  it("Reload reloads the page and clears nothing (a fresh client keeps this browser's copy)", () => {
    const { clear, reload } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled();
  });

  it("Discard asks first and tells the user to copy what they need and close the page's other tabs", async () => {
    const { clear, reload } = setup();
    fireEvent.click(discardButton());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("copy anything you need");
    expect(dialog.textContent).toContain("Close any other tabs of this page");
    expect(clear).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("confirming Discard clears this browser's copy, THEN reloads", async () => {
    const { calls } = setup();
    fireEvent.click(discardButton());
    await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Discard and reload" }),
      );
    });
    await waitFor(() => expect(calls).toEqual(["clear", "reload"]));
  });

  it("cancelling Discard clears and reloads nothing", async () => {
    const { clear, reload } = setup();
    fireEvent.click(discardButton());
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(clear).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("a failed clear does not reload (the reload would replay the same copy) and says so", async () => {
    const { calls } = setup(async () => {
      throw new Error("blocked");
    });
    fireEvent.click(discardButton());
    await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Discard and reload" }),
      );
    });
    await screen.findByText(
      "This browser's copy could not be cleared. Close the page's other tabs and try again.",
    );
    expect(calls).toEqual(["clear"]);
  });

  // #794: Escape, the X and the overlay close through onClose. Closing mid-clear hid a failed clear's message (it renders
  // only in the dialog) and left it stale for the next open.
  it("the confirm cannot be closed while the clear runs, so a failed clear is still shown", async () => {
    let rejectClear!: (e: Error) => void;
    const { calls } = setup(
      () =>
        new Promise<void>((_, reject) => {
          rejectClear = reject;
        }),
    );
    fireEvent.click(discardButton());
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Discard and reload" }),
      );
    });
    expect(calls).toEqual(["clear"]);
    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    const close = document.querySelector<HTMLButtonElement>(
      ".mantine-Modal-close",
    );
    expect(close).not.toBeNull();
    fireEvent.click(close!);
    // Mantine unmounts a closed dialog after its transition: give it the time it would take.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(screen.getByRole("dialog")).toBeTruthy();
    await act(async () => {
      rejectClear(new Error("blocked"));
    });
    await screen.findByText(
      "This browser's copy could not be cleared. Close the page's other tabs and try again.",
    );
    expect(calls).toEqual(["clear"]); // never reloaded
    // Once the clear settled, the dialog closes again.
    fireEvent.click(close!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

// cccvu/wiki-v2#810 — after a 1009 the oversized change is in this browser's copy, which a reload replays
// (and the server closes 1009 again), so only Discard recovers: the notice leads with it and offers no Reload.
describe("CollabRefusalNotice after a 1009 (too-big)", () => {
  it("says the change is too large, offers no Reload, and makes Discard the primary (filled) button", () => {
    setup(undefined, "too-big");
    expect(screen.getByRole("alert").textContent).toContain(
      "too large to send",
    );
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    const discard = discardButton();
    expect(discard.getAttribute("data-variant")).toBe("filled");
  });

  it("Discard still asks first, then clears this browser's copy and reloads", async () => {
    const { calls } = setup(undefined, "too-big");
    fireEvent.click(discardButton());
    await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Discard and reload" }),
      );
    });
    await waitFor(() => expect(calls).toEqual(["clear", "reload"]));
  });

  it("a failed clear still does not reload", async () => {
    const { calls } = setup(async () => {
      throw new Error("blocked");
    }, "too-big");
    fireEvent.click(discardButton());
    await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Discard and reload" }),
      );
    });
    await screen.findByText(
      "This browser's copy could not be cleared. Close the page's other tabs and try again.",
    );
    expect(calls).toEqual(["clear"]);
  });

  // Anti-vacuity: every other refusal keeps Reload first and Discard secondary.
  it("generic: Reload is offered and Discard is not the primary button", () => {
    setup();
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    expect(discardButton().getAttribute("data-variant")).toBe("default");
    expect(screen.getByRole("alert").textContent).not.toContain(
      "too large to send",
    );
  });
});

// cccvu/wiki-v2#827 — the new refusals are Discard-first too (a reload replays the same copy); "compacted" opens the
// current version instead of reloading the old one.
describe("CollabRefusalNotice: the #827 kinds", () => {
  it.each([
    ["too-complex", "too complex for the server to apply"],
    ["page-full", "at its size limit"],
    ["compacted", "if there are any, cannot be merged"],
  ] as [CollabRefusalKind, string][])(
    "%s says why, offers no Reload, and leads with Discard",
    (kind, text) => {
      setup(undefined, kind);
      expect(screen.getByRole("alert").textContent).toContain(text);
      expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
      const primary = screen.getByRole("button", {
        name:
          kind === "compacted"
            ? "Open the current version"
            : "Discard this browser's copy",
      });
      expect(primary.getAttribute("data-variant")).toBe("filled");
    },
  );

  // #846: a copy from before #827, or one whose replay never settled, counts as dirty without holding a change, so the
  // compacted notice never claims one was lost; with the server's version on screen, there is nothing to copy from it.
  it("compacted never says a change was not saved, and follows the view on screen", () => {
    for (const showsLocalCopy of [true, false]) {
      const { unmount } = setup(undefined, "compacted", { showsLocalCopy });
      const text = screen.getByRole("alert").textContent ?? "";
      expect(text).toContain("This page was optimized on the server");
      expect(text).toContain("if there are any");
      expect(text).not.toContain("not saved");
      if (showsLocalCopy) {
        expect(text).toContain("Copy anything you need from the page");
      } else {
        expect(text).not.toContain("Copy anything you need from the page");
        expect(text).toContain("not shown here");
      }
      unmount();
    }
  });

  it("the other Discard-first kinds keep the not-saved title", () => {
    for (const kind of ["too-big", "too-complex", "page-full"] as const) {
      const { unmount } = setup(undefined, kind, { showsLocalCopy: false });
      expect(screen.getByRole("alert").textContent).toContain(
        "A change from this browser was not saved",
      );
      unmount();
    }
  });

  it("compacted: Open the current version asks first, clears the old copy, THEN opens the current version", async () => {
    const { calls } = setup(undefined, "compacted");
    fireEvent.click(
      screen.getByRole("button", { name: "Open the current version" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("copy anything you need");
    expect(calls).toEqual([]);
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: "Discard and open the current version",
        }),
      );
    });
    await waitFor(() => expect(calls).toEqual(["clear", "reload"]));
  });

  it("compacted: a failed clear opens nothing (the old copy could merge back)", async () => {
    const { calls } = setup(async () => {
      throw new Error("blocked");
    }, "compacted");
    fireEvent.click(
      screen.getByRole("button", { name: "Open the current version" }),
    );
    await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: "Discard and open the current version",
        }),
      );
    });
    await screen.findByText(
      "This browser's copy could not be cleared. Close the page's other tabs and try again.",
    );
    expect(calls).toEqual(["clear"]);
  });
});

describe("CollabPageNotices (#827)", () => {
  function show(
    access: Partial<CollabAccessState>,
    compactedTo: number | null = null,
    view: { passive?: boolean; canEdit?: boolean; showsLocalCopy?: boolean; slugId?: string } = {},
  ) {
    const openCurrentVersion = vi.fn();
    const clearLocalCopy = vi.fn(async () => {});
    render(
      <MantineProvider>
        <CollabPageNotices
          access={{ ...initialCollabAccess, ...access }}
          epoch={{ compactedTo, openCurrentVersion }}
          clearLocalCopy={clearLocalCopy}
          {...view}
        />
      </MantineProvider>,
    );
    return { openCurrentVersion, clearLocalCopy };
  }

  it("shows nothing for a healthy editor", () => {
    show({});
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("compacting: a status banner (not an alert that steals focus) that says editing resumes on its own", () => {
    show({ compacting: true, tryLaterAttempts: 1 });
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("This page is being optimized");
    expect(status.textContent).toContain("resumes on its own");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("a generic refusal's copy follows its rule's cause, and passive / showsLocalCopy reach the notice", () => {
    show({ refused: true, refusalKind: "generic", refusedRule: "root" });
    expect(screen.getByRole("alert").textContent).toContain("stored copy");
    cleanup();
    show({ refused: true, refusalKind: "generic", refusedRule: "schema" }, null, { passive: true });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("A change from this browser was not saved");
  });

  it("#845: canEdit reaches the notice: a reader's paused notice names live updates", () => {
    show({ refused: true, refusalKind: "generic", refusedRule: "root" }, null, { passive: true, canEdit: false });
    expect(screen.getByRole("status").textContent).toContain("Live updates are paused on this page");
    cleanup();
    show({ refused: true, refusalKind: "generic", refusedRule: "root" }, null, { passive: true });
    expect(screen.getByRole("status").textContent).toContain("Editing is paused on this page"); // default: a writer
  });

  // #847: this browser's own copy broke (collab-copy-health.ts): the stored-copy notice, with both recoveries
  it("a broken local copy shows the stored-copy notice with Reload and a Discard that asks first", async () => {
    const access = nextCollabAccess(initialCollabAccess, { kind: "local-copy-broken" }).state;
    expect(access.refusedRule).toBe(COLLAB_LOCAL_COPY_RULE);
    const { clearLocalCopy } = show(access, null, { showsLocalCopy: false });
    const text = screen.getByRole("alert").textContent ?? "";
    expect(text).toContain(
      "This browser's stored copy of the page does not match the server",
    );
    expect(text).not.toContain("not saved");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    fireEvent.click(discardButton());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("cannot be recovered"); // the server's version is on screen
    expect(screen.getByRole("button", { name: "Discard and reload" })).toBeTruthy();
    expect(clearLocalCopy).not.toHaveBeenCalled(); // never discarded without the confirm
  });

  // #536: the revalidator narrowed a writer to a reader; the editor stops taking input, and this says why
  describe("demoted (#536)", () => {
    const DEMOTED = "You can view this page but no longer edit it.";
    const demoted = () => {
      const writer = nextCollabAccess(initialCollabAccess, { kind: "authenticated", scope: "read-write" }).state;
      return nextCollabAccess(writer, { kind: "authenticated", scope: "readonly" }).state;
    };

    const colourOf = (el: HTMLElement) =>
      /--mantine-color-(\w+)-light/.exec(el.getAttribute("style") ?? "")?.[1];

    // The file header's rule: an alert when the editor was editable under the cursor, a status when passive
    it("in Edit mode, a demoted editor shows a blue alert that says why it stopped (no focus move, no action)", () => {
      const outside = document.createElement("button");
      document.body.appendChild(outside);
      outside.focus();
      show(demoted());
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toBe(`Your access changed${DEMOTED}`); // title, then body
      expect(colourOf(alert)).toBe("blue");
      expect(document.activeElement).toBe(outside);
      expect(screen.queryByRole("status")).toBeNull();
      expect(screen.queryAllByRole("button")).toEqual([outside]); // no action of its own
      outside.remove();
    });

    it("passive (Read mode or no edit permission): the same notice as a status", () => {
      show(demoted(), null, { passive: true });
      const status = screen.getByRole("status");
      expect(status.textContent).toBe(`Your access changed${DEMOTED}`);
      expect(colourOf(status)).toBe("blue");
      expect(screen.queryByRole("alert")).toBeNull();
    });

    const UNSAVED = "Edits you made after the change were not saved.";

    it("a clean copy: the access sentence alone", () => {
      show(demoted());
      expect(screen.getByRole("alert").textContent).not.toContain(UNSAVED);
    });

    it("a dirty copy: both sentences, in red, alert or status by the view, still with no action", () => {
      show({ ...demoted(), demotedUnsaved: true });
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toBe(`Your access changed${DEMOTED} ${UNSAVED}`);
      expect(colourOf(alert)).toBe("red");
      expect(document.activeElement).not.toBe(alert);
      expect(screen.queryByRole("button")).toBeNull();
      cleanup();
      show({ ...demoted(), demotedUnsaved: true }, null, { passive: true });
      const status = screen.getByRole("status");
      expect(status.textContent).toBe(`Your access changed${DEMOTED} ${UNSAVED}`);
      expect(colourOf(status)).toBe("red");
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("a reader read-only from the start sees nothing, and access restored clears it", () => {
      show(nextCollabAccess(initialCollabAccess, { kind: "authenticated", scope: "readonly" }).state);
      expect(screen.queryByRole("status")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      cleanup();
      show(nextCollabAccess(demoted(), { kind: "authenticated", scope: "read-write" }).state);
      expect(screen.queryByRole("status")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    // A page in the trash is also answered read-only: the trash check (demoted-page-check.ts) holds the notice back
    it("asks the trash check with the page's slug, and shows nothing when it holds the notice back", () => {
      const seen: Array<[boolean, string | undefined]> = [];
      demotedNoticeShown.fn = (d, slug) => (seen.push([d, slug]), false);
      try {
        show(demoted(), null, { slugId: "abc123" });
        expect(seen).toContainEqual([true, "abc123"]);
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.queryByRole("status")).toBeNull();
      } finally {
        demotedNoticeShown.fn = (d) => d;
      }
    });

    it("a refusal or a compaction takes its place (one notice at a time)", () => {
      show({ ...demoted(), refused: true, refusalKind: "page-full" });
      expect(screen.getByRole("alert").textContent).toContain("at its size limit");
      expect(document.body.textContent).not.toContain(DEMOTED);
      cleanup();
      show({ ...demoted(), compacting: true, tryLaterAttempts: 1 });
      expect(screen.getByRole("status").textContent).toContain("This page is being optimized");
      expect(document.body.textContent).not.toContain(DEMOTED);
    });
  });

  it("a refusal shows its kind's notice", () => {
    show({ refused: true, refusalKind: "page-full" });
    expect(screen.getByRole("alert").textContent).toContain(
      "at its size limit",
    );
  });

  // A clean copy is switching to the new epoch: a notice would flash and vanish.
  it("an epoch change shows nothing until the copy is known dirty", () => {
    show({ refused: true, refusalKind: "compacted", epochChangedTo: 2 });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("a dirty copy's epoch change shows the compacted notice, whose Discard opens the current version", async () => {
    const { openCurrentVersion, clearLocalCopy } = show(
      { refused: true, refusalKind: "compacted", epochChangedTo: 2 },
      2,
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "cannot be merged",
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "Copy anything you need from the page",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Open the current version" }),
    );
    await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: "Discard and open the current version",
        }),
      );
    });
    await waitFor(() => expect(openCurrentVersion).toHaveBeenCalledTimes(1));
    expect(clearLocalCopy).toHaveBeenCalledTimes(1);
  });

  it("showsLocalCopy reaches the compacted notice", () => {
    show({ refused: true, refusalKind: "compacted", epochChangedTo: 2 }, 2, {
      showsLocalCopy: false,
    });
    const text = screen.getByRole("alert").textContent ?? "";
    expect(text).toContain("not shown here");
    expect(text).not.toContain("Copy anything you need from the page");
  });
});

// The ledger-echo case (#781): the copy follows the rule's cause, so a writer who typed nothing is never told their
// work was lost (one red "Your latest changes were not saved" for every rule would).
describe("CollabRefusalNotice copy by cause", () => {
  const alertText = () => screen.getByRole("alert").textContent ?? "";
  const alertBox = () => screen.getByRole("alert");

  it("copy (the incident: a stored copy the server disagrees with) claims no lost change and keeps both recoveries", () => {
    setup(undefined, false, { cause: "copy" });
    expect(alertText()).not.toContain("not saved");
    expect(alertText()).not.toContain("Your");
    expect(alertText()).toContain("Editing is paused on this page");
    expect(alertText()).toContain("stored copy");
    expect(alertText()).toContain("other people's edits no longer appear here");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    expect(discardButton().getAttribute("data-variant")).toBe("default");
  });

  it("change (a change made here broke a rule) is the only cause that says a change was not saved", () => {
    setup(undefined, false, { cause: "change" });
    expect(alertText()).toContain("A change from this browser was not saved");
    expect(alertText()).toContain("other people's edits no longer appear here");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    expect(discardButton().getAttribute("data-variant")).toBe("default");
  });

  // Reload and Discard are the only ways out of a refused page, so every cause keeps both, in Edit and in Read mode alike;
  // only too big drops Reload (a reload would replay the oversized change).
  it("every cause, passive or not, offers Reload and a secondary Discard", () => {
    for (const cause of ["change", "copy", "other"] as const) {
      for (const passive of [false, true]) {
        const { unmount } = setup(undefined, false, { cause, passive });
        expect(screen.getAllByRole("button", { name: "Reload" })).toHaveLength(1);
        expect(discardButton().getAttribute("data-variant")).toBe("default");
        unmount();
      }
    }
  });

  it("other (the server could not decide, or a rule this bundle does not know) is generic", () => {
    setup(undefined, false, { cause: "other" });
    expect(alertText()).toContain("Editing is paused on this page");
    expect(alertText()).toContain("stopped syncing");
    expect(alertText()).not.toContain("not saved");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    expect(discardButton()).toBeTruthy();
  });

  it("too big keeps its own copy, says live edits stopped, and wins over any cause", () => {
    setup(undefined, true, { cause: "copy" });
    expect(alertText()).toContain("too large to send");
    expect(alertText()).toContain("A change from this browser was not saved");
    expect(alertText()).toContain("other people's edits no longer appear here");
  });

  // Anti-vacuity: each cause (and too big) renders its own text.
  it("every cause renders a distinct notice", () => {
    const texts = new Set<string>();
    for (const [tooBig, cause] of [
      [false, "change"],
      [false, "copy"],
      [false, "other"],
      [true, "other"],
    ] as const) {
      const { unmount } = setup(undefined, tooBig, { cause });
      texts.add(alertText());
      unmount();
    }
    expect(texts.size).toBe(4);
  });

  // Colour follows impact: red only when a change was not saved. The paused causes are blue, not yellow: Mantine's light
  // yellow alert title (yellow-9 on yellow-1) is about 2.7:1, under WCAG 1.4.3's 4.5:1 for its size.
  it("is red only for change and too big; the paused causes are blue, never yellow", () => {
    for (const [tooBig, cause, colour] of [
      [false, "change", "red"],
      [true, "other", "red"],
      [false, "copy", "blue"],
      [false, "other", "blue"],
    ] as const) {
      const { unmount } = setup(undefined, tooBig, { cause });
      const style = alertBox().getAttribute("style") ?? "";
      expect([cause, tooBig, style]).toEqual([
        cause,
        tooBig,
        expect.stringContaining(`--mantine-color-${colour}-light`),
      ]);
      expect(style).not.toContain("yellow");
      unmount();
    }
  });
});

describe("CollabRefusalNotice in Read mode or without edit permission (passive)", () => {
  it("is a status that does not take focus, with the same text", () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    setup(undefined, false, { cause: "copy", passive: true });
    expect(screen.queryByRole("alert")).toBeNull();
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("stored copy");
    expect(document.activeElement).toBe(outside);
    expect(document.activeElement).not.toBe(status);
    outside.remove();
  });

  it("switching to Edit makes it an alert and moves focus to it", () => {
    const { rerender } = setup(undefined, false, { cause: "copy", passive: true });
    expect(document.activeElement).not.toBe(screen.getByRole("status"));
    rerender({ cause: "copy", passive: false });
    const alert = screen.getByRole("alert");
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.activeElement).toBe(alert);
  });

  it("switching back to Read never moves focus away from where the user put it", () => {
    const { rerender } = setup(undefined, false, { cause: "copy", passive: false });
    expect(document.activeElement).toBe(screen.getByRole("alert"));
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    rerender({ cause: "copy", passive: true });
    expect(screen.getByRole("status")).toBeTruthy();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});

// #845: a reader never edits, so a paused notice tells them what they lost: other people's live edits.
describe("CollabRefusalNotice for a user without edit permission (canEdit)", () => {
  it.each(["other", "copy"] as const)("a %s pause is titled 'Live updates are paused on this page', never 'Editing is paused'", (cause) => {
    setup(undefined, false, { cause, passive: true, canEdit: false });
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Live updates are paused on this page");
    // Title and body: a reader's notice never says editing is paused (any case).
    expect(status.textContent!.toLowerCase()).not.toContain("editing is paused");
    expect(status.textContent).toContain("other people's edits no longer appear here");
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });

  it("a writer (canEdit, the default) in Read mode keeps 'Editing is paused on this page'", () => {
    setup(undefined, false, { cause: "other", passive: true, canEdit: true });
    expect(screen.getByRole("status").textContent).toContain("Editing is paused on this page");
    expect(screen.getByRole("status").textContent).toContain("so editing is paused and other people's edits");
    cleanup();
    setup(undefined, false, { cause: "other", passive: true });
    expect(screen.getByRole("status").textContent).toContain("Editing is paused on this page");
  });

  it("a change that was not saved keeps its title for a reader too (it is about this browser's copy)", () => {
    setup(undefined, false, { cause: "change", passive: true, canEdit: false });
    expect(screen.getByRole("status").textContent).toContain("A change from this browser was not saved");
  });
});

describe("the Discard confirm and the view on screen (showsLocalCopy)", () => {
  it("with this browser's copy on screen, it asks the user to copy what they need first", async () => {
    setup(undefined, false, { showsLocalCopy: true });
    fireEvent.click(discardButton());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Any changes in this browser");
    expect(dialog.textContent).toContain("copy anything you need");
    expect(dialog.textContent).not.toContain("last version the server saved");
  });

  it("with the server's saved version on screen, it says unsent changes are not shown and cannot be recovered", async () => {
    setup(undefined, false, { showsLocalCopy: false });
    fireEvent.click(discardButton());
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Any changes in this browser");
    expect(dialog.textContent).toContain("last version the server saved");
    expect(dialog.textContent).toContain("cannot be recovered");
    expect(dialog.textContent).not.toContain("copy anything you need");
    expect(dialog.textContent).toContain("Close any other tabs of this page");
  });
});

// i18next reads ":" in a key as a namespace separator, so a translated string with a colon would render wrongly.
it("no notice string contains a colon", () => {
  const source = readFileSync(join(__dirname, "collab-refusal-notice.tsx"), "utf8");
  const keys = [...source.matchAll(/\bt\(\s*"([^"]+)"/g)].map((m) => m[1]);
  expect(keys.length).toBeGreaterThanOrEqual(15);
  expect(keys.filter((k) => k.includes(":"))).toEqual([]);
});
