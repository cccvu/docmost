import { describe, it, expect, vi, beforeEach } from "vitest";

const init = vi.hoisted(() => vi.fn());
vi.mock("posthog-js", () => ({ default: { init } }));
vi.mock("@/lib/config.ts", () => ({
  getPostHogHost: () => "https://ph.example",
  getPostHogKey: () => "key",
}));

import { initPostHog, stripFragments } from "./posthog-init";

beforeEach(() => init.mockClear());

describe("posthog init keeps URL fragments out of captured events", () => {
  it("registers the fragment scrubber as before_send", () => {
    initPostHog();
    expect(init).toHaveBeenCalledTimes(1);
    expect(init.mock.calls[0][1].before_send).toBe(stripFragments);
  });

  it("drops the fragment but keeps path and query on every URL property", () => {
    const event = stripFragments({
      properties: {
        $current_url: "https://w.example/login/verify?a=1#token=SECRET",
        $referrer: "https://w.example/x#token=SECRET",
        $initial_current_url: "https://w.example/#token=SECRET",
        $set: { $initial_current_url: "https://w.example/#token=SECRET" },
        other: "keep#this",
      },
    });
    const text = JSON.stringify(event);
    expect(text).not.toContain("SECRET");
    expect(event.properties.$current_url).toBe("https://w.example/login/verify?a=1");
    expect(event.properties.other).toBe("keep#this");
  });

  it("passes a null event or an event without properties through", () => {
    expect(stripFragments(null)).toBeNull();
    const bare = {};
    expect(stripFragments(bare)).toBe(bare);
  });
});
