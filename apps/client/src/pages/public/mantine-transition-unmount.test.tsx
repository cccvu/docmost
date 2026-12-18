import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { useEffect, useState } from "react";
import { Button, MantineProvider } from "@mantine/core";

/**
 * cccvu/wiki-v2#987. Mantine's `useTransition` (Button's loader uses it) runs frame -> frame -> setTimeout. In
 * Mantine 9.3.2, when a `loading` change was committed but its effect had not run yet, the first frame's
 * flushSync ran that effect, which started a second chain, and the frame then overwrote the id it kept.
 * Unmount cancelled only the kept id, so a 150 ms timer outlived the test and fired after Vitest removed
 * `window`, failing the run after every test passed ("window is not defined"). Mantine 9.7.2 fixed it (PR 9263).
 *
 * No wall clock: frames are a manual queue, and the timers use-transition schedules are recorded, never armed.
 */

type Frame = { id: number; cb: FrameRequestCallback; fromTransition: boolean };

function isTransitionStack() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  try {
    return (new Error().stack ?? "").includes("use-transition");
  } finally {
    Error.stackTraceLimit = limit;
  }
}

let frames: Frame[];
let nextFrameId: number;
let inFrame: boolean;
// Evidence that the race happened: use-transition code that runs ONLY from an effect or its cleanup
// (clearAllTimeouts -> cancelAnimationFrame) ran while a frame callback was running.
let transitionCancelsInsideFrame: number;
let transitionCancels: number;
let transitionFrameRequests: number;
// The timers use-transition scheduled and nobody cleared. They are never armed, so a leak cannot fire.
let pendingTransitionTimers: Set<object>;
let transitionTimersScheduled: number;

// Like a browser (and jsdom): a callback cancelled while the frame runs is skipped. A frame is not an act
// scope, as in the app.
function runFrame() {
  const due = frames.map((f) => f.id);
  inFrame = true;
  try {
    outsideAct(() => {
      for (const id of due) {
        const f = frames.find((x) => x.id === id);
        if (!f) continue;
        frames = frames.filter((x) => x.id !== id);
        f.cb(0);
      }
    });
  } finally {
    inFrame = false;
  }
}

function drainFrames() {
  for (let i = 0; i < 10 && frames.length > 0; i++) runFrame();
  expect(
    frames,
    "frames still queued after 10 drain rounds: a callback keeps requesting new frames (a loop, or a React/Mantine change)",
  ).toEqual([]);
}

const pendingTransitionFrames = () => frames.filter((f) => f.fromTransition);

const macrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

// Lets the Scheduler render and commit a default-lane update, but not run its passive effects. React
// yields after a commit (requestPaint) and runs them in a later macrotask, so checking after each one
// stops between the commit and its effects.
async function untilCommitted(committed: () => boolean) {
  for (let i = 0; i < 20 && !committed(); i++) await macrotask();
  expect(
    committed(),
    "React did not commit the default-lane update within 20 macrotasks (React scheduler behaviour changed?)",
  ).toBe(true);
}

// A default-lane update, as a promise's `.finally` produces in the app. Not wrapped in act, so the act
// environment flag is off while it runs (React would otherwise warn) and back on for RTL's own act calls.
function outsideAct(fn: () => void) {
  const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = g.IS_REACT_ACT_ENVIRONMENT;
  g.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    fn();
  } finally {
    g.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

beforeEach(() => {
  frames = [];
  nextFrameId = 0;
  inFrame = false;
  transitionCancelsInsideFrame = 0;
  transitionCancels = 0;
  transitionFrameRequests = 0;
  pendingTransitionTimers = new Set();
  transitionTimersScheduled = 0;

  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const fromTransition = isTransitionStack();
    if (fromTransition) transitionFrameRequests++;
    const id = ++nextFrameId;
    frames.push({ id, cb, fromTransition });
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    if (isTransitionStack()) {
      transitionCancels++;
      if (inFrame) transitionCancelsInsideFrame++;
    }
    frames = frames.filter((f) => f.id !== id);
  });

  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: TimerHandler,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (!isTransitionStack()) return realSetTimeout(handler, ms, ...args);
    transitionTimersScheduled++;
    const handle = { useTransitionTimer: transitionTimersScheduled };
    pendingTransitionTimers.add(handle);
    return handle;
  }) as typeof setTimeout);
  vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
    handle?: unknown,
  ) => {
    if (pendingTransitionTimers.delete(handle as object)) return;
    realClearTimeout(handle as Parameters<typeof clearTimeout>[0]);
  }) as typeof clearTimeout);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Harness = {
  container: HTMLElement;
  button: () => HTMLButtonElement | null;
  setLoading: (value: boolean) => void;
  setShown: (value: boolean) => void;
};

function renderLoadingButton(): Harness {
  const h = {} as Harness;
  function App() {
    const [loading, setLoading] = useState(false);
    const [shown, setShown] = useState(true);
    useEffect(() => {
      // State setters are stable, so capturing them once at mount is enough.
      h.setLoading = setLoading;
      h.setShown = setShown;
    }, []);
    return shown ? <Button loading={loading}>Go</Button> : <span>gone</span>;
  }
  h.container = render(
    <MantineProvider>
      <App />
    </MantineProvider>,
  ).container;
  h.button = () => h.container.querySelector("button");
  return h;
}

// loading goes true (in act: its effects run and the enter transition queues its first frame), then false
// outside act, as a promise's `.finally` does in the app. The first frame then runs while the false commit's
// effect is still pending, which is the #987 race. Asserts that the race really happened.
async function startExitInsideTheEnterFrame(h: Harness) {
  act(() => h.setLoading(true));
  expect(
    h.button()!.getAttribute("data-loading"),
    "React did not commit loading=true inside act",
  ).toBe("true");
  expect(
    pendingTransitionFrames(),
    "React's effect for loading=true did not make use-transition request exactly one enter frame (effect ordering changed, or isTransitionStack no longer matches)",
  ).toHaveLength(1);

  const requestsBefore = transitionFrameRequests;
  const cancelsBefore = transitionCancels;
  outsideAct(() => h.setLoading(false));
  await untilCommitted(() => !h.button()!.hasAttribute("data-loading"));
  // Committed, but the effect that starts the exit transition has not run: no frame, no cancel yet.
  expect(
    transitionFrameRequests,
    "React ran the loading=false effect at commit, before the enter frame: the wiki-v2 #987 precondition (a committed change whose effect is still pending) no longer holds",
  ).toBe(requestsBefore);
  expect(
    transitionCancels,
    "React ran the loading=false effect's cleanup at commit, before the enter frame: the wiki-v2 #987 precondition no longer holds",
  ).toBe(cancelsBefore);

  runFrame(); // the enter frame's flushSync runs that pending effect
  expect(
    transitionCancelsInsideFrame,
    "React's flushSync inside the enter frame did not run the pending effect's cleanup (clearAllTimeouts): the wiki-v2 #987 race no longer reproduces",
  ).toBeGreaterThan(0);
  expect(
    transitionFrameRequests,
    "React's flushSync inside the enter frame did not start the exit transition's frame: the wiki-v2 #987 race no longer reproduces",
  ).toBeGreaterThan(requestsBefore);
}

// Reports what is wrong: the leaked frame ids, the timers scheduled after unmount, or the timers left uncleared.
function expectNothingScheduledAfterUnmount() {
  expect(
    pendingTransitionFrames().map((f) => f.id),
    "use-transition frames still queued after unmount (the wiki-v2 #987 leak: unmount cancelled only the kept id)",
  ).toEqual([]);
  const scheduledAtUnmount = transitionTimersScheduled;
  drainFrames();
  expect(
    transitionTimersScheduled - scheduledAtUnmount,
    "use-transition scheduled timers after unmount, when a leaked frame ran (the wiki-v2 #987 leak)",
  ).toBe(0);
  expect(
    pendingTransitionTimers.size,
    "use-transition timers left uncleared after unmount: one would fire after Vitest removes window (the wiki-v2 #987 leak)",
  ).toBe(0);
}

describe("Mantine useTransition leaves nothing scheduled after unmount (#987)", () => {
  // Positive control: the detector must see a scheduled transition at all, or every "nothing is scheduled"
  // assertion below passes vacuously (a Mantine rename of the use-transition file would do that).
  it("detector self-check: isTransitionStack catches the frame and the timer a mounted Button schedules, and unmount clears both", () => {
    expect(
      isTransitionStack(),
      "isTransitionStack matched a stack that is not use-transition code (detector too broad)",
    ).toBe(false);

    const h = renderLoadingButton();
    act(() => h.setLoading(true));
    expect(
      pendingTransitionFrames(),
      "isTransitionStack no longer recognises use-transition's requestAnimationFrame (Mantine renamed or bundled the file?): the specs below would pass vacuously",
    ).toHaveLength(1);

    drainFrames();
    expect(
      pendingTransitionTimers.size,
      "isTransitionStack no longer recognises use-transition's setTimeout, or use-transition stopped scheduling one after its frames (Mantine changed): the specs below would pass vacuously",
    ).toBe(1);
    expect(transitionTimersScheduled).toBe(1);

    cleanup();
    expect(
      pendingTransitionTimers.size,
      "unmounting a settled Button left its use-transition timer uncleared",
    ).toBe(0);
  });

  it("a test's unmount (RTL cleanup) cancels the exit transition started inside a frame", async () => {
    const h = renderLoadingButton();
    await startExitInsideTheEnterFrame(h);

    cleanup();
    expectNothingScheduledAfterUnmount();
  });

  it("the app's own unmount (a default-lane update, effects run by the Scheduler) cancels it too", async () => {
    const h = renderLoadingButton();
    await startExitInsideTheEnterFrame(h);

    const cancelsBefore = transitionCancels;
    const cancelsInsideFrameBefore = transitionCancelsInsideFrame;
    outsideAct(() => h.setShown(false)); // e.g. navigating away after sign-in
    await untilCommitted(() => h.button() === null);
    // The unmount cleanup runs in a later Scheduler task, outside any frame.
    await untilCommitted(() => transitionCancels > cancelsBefore);
    expect(
      transitionCancelsInsideFrame,
      "the unmount cleanup ran inside a frame: React ran the passive effects early, so this test no longer models the app's Scheduler-driven unmount",
    ).toBe(cancelsInsideFrameBefore);

    expectNothingScheduledAfterUnmount();
  });
});
