import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";

// Control the cloud/telemetry gate per test.
const isCloud = vi.fn(() => false);
const isPostHogEnabled = vi.fn(() => false);
vi.mock("@/lib/config.ts", () => ({
  isCloud: () => isCloud(),
  isPostHogEnabled: () => isPostHogEnabled(),
}));

// The lazy posthog-init chunk is spied so we can assert whether the runtime gate loads/initializes posthog.
// This proves the isCloud()/isPostHogEnabled() EFFECT gate (a self-hosted visitor never triggers the dynamic
// import); the separate "posthog-js is off the eager import graph" guarantee is enforced by the mustStayLazy
// budget lane (build/precompress.ts), not here.
const initPostHog = vi.fn();
vi.mock("./posthog-init.ts", () => ({ initPostHog }));

import { PostHogAnalytics } from "./posthog-analytics";

function ClearFragment() {
  const navigate = useNavigate();
  return (
    <button
      onClick={() =>
        navigate({ pathname: "/login/verify", hash: "" }, { replace: true })
      }
    >
      clear
    </button>
  );
}

const renderAt = (url: string) =>
  render(
    <MemoryRouter initialEntries={[url]}>
      <ClearFragment />
      <PostHogAnalytics>
        <div data-testid="child">app</div>
      </PostHogAnalytics>
    </MemoryRouter>,
  );

beforeEach(() => {
  isCloud.mockReturnValue(false);
  isPostHogEnabled.mockReturnValue(false);
  initPostHog.mockClear();
});

describe("PostHogAnalytics (issue #406)", () => {
  it("self-hosted: renders children and never loads posthog", async () => {
    renderAt("/");
    expect(screen.getByTestId("child").textContent).toBe("app");
    // Give any (unexpected) dynamic import a couple of microtask ticks to resolve.
    await Promise.resolve();
    await Promise.resolve();
    expect(initPostHog).not.toHaveBeenCalled();
  });

  it("cloud but telemetry not configured: renders children and does not initialize", async () => {
    isCloud.mockReturnValue(true);
    isPostHogEnabled.mockReturnValue(false);
    renderAt("/");
    expect(screen.getByTestId("child").textContent).toBe("app");
    await Promise.resolve();
    await Promise.resolve();
    expect(initPostHog).not.toHaveBeenCalled();
  });

  it("cloud + enabled: initializes posthog once without remounting children", async () => {
    isCloud.mockReturnValue(true);
    isPostHogEnabled.mockReturnValue(true);
    renderAt("/");
    // Children render immediately (never suspended/blank while posthog loads).
    const before = screen.getByTestId("child");
    expect(before.textContent).toBe("app");

    await waitFor(() => expect(initPostHog).toHaveBeenCalledTimes(1));

    // Same DOM node after init: the wrapper's element type never changes, so <App/> is not remounted (C1).
    expect(screen.getByTestId("child")).toBe(before);
  });

  it("cloud + enabled: asks again when the address fragment changes", async () => {
    isCloud.mockReturnValue(true);
    isPostHogEnabled.mockReturnValue(true);
    renderAt("/login/verify#token=x");
    await waitFor(() => expect(initPostHog).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "clear" }));
    await waitFor(() => expect(initPostHog).toHaveBeenCalledTimes(2));
  });

  it("a failed analytics load is reported with console.warn, never thrown", async () => {
    isCloud.mockReturnValue(true);
    isPostHogEnabled.mockReturnValue(true);
    const err = new Error("chunk failed");
    initPostHog.mockImplementationOnce(() => {
      throw err;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      renderAt("/");
      await waitFor(() =>
        expect(warn).toHaveBeenCalledWith("[posthog] analytics failed to load", err),
      );
      expect(screen.getByTestId("child").textContent).toBe("app");
    } finally {
      warn.mockRestore();
    }
  });
});
