import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Same load-bearing guarantee as the password login (issue #46), now for passwordless: a verified
// sign-in only sets the PLATFORM session, so openDocmostSession() (the BFF bridge) MUST run before
// navigating, and a bridge failure must roll the platform session back and NOT navigate.

const navigateMock = vi.fn();

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => navigateMock };
});

vi.mock("@/features/auth/services/auth-service", () => ({
  openDocmostSession: vi.fn(async () => {}),
  logout: vi.fn(async () => {}),
}));

vi.mock("@/features/public/services/public-service.ts", () => ({
  requestPasswordless: vi.fn(async () => ({ message: "ok" })),
  verifyPasswordless: vi.fn(async () => ({
    id: "u1",
    email: "a@b.edu",
    workspaceId: "ws",
  })),
}));

vi.mock("@mantine/notifications", () => ({ notifications: { show: vi.fn() } }));

// #818: the nudge's two inputs (a built-in authenticator; "Don't ask again on this device").
const nudge = vi.hoisted(() => ({
  platformAuthenticator: vi.fn(async (): Promise<boolean> => false),
  dismissed: vi.fn((): boolean => false),
}));
vi.mock("@/features/passkeys/lib/capabilities.ts", () => ({
  platformAuthenticatorAvailable: () => nudge.platformAuthenticator(),
}));
vi.mock("@/features/passkeys/lib/nudge-storage.ts", () => ({
  isPasskeyNudgeDismissed: () => nudge.dismissed(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (s: string) => s }),
}));

import {
  logout,
  openDocmostSession,
} from "@/features/auth/services/auth-service";
import {
  requestPasswordless,
  verifyPasswordless,
} from "@/features/public/services/public-service.ts";
import {
  usePasswordless,
  type VerifiedSignIn,
} from "@/features/public/hooks/use-passwordless.ts";
import { notifications } from "@mantine/notifications";

describe("usePasswordless().completeSignIn — verify → BFF bridge → navigate", () => {
  beforeEach(() => vi.clearAllMocks());

  it("runs the BFF exchange AFTER verify and BEFORE navigating", async () => {
    const { result } = renderHook(() => usePasswordless());

    await act(async () => {
      await result.current.completeSignIn({ token: "raw-link-token" });
    });

    expect(verifyPasswordless).toHaveBeenCalledWith({
      token: "raw-link-token",
    });
    expect(openDocmostSession).toHaveBeenCalledTimes(1);
    expect(navigateMock).toHaveBeenCalledTimes(1);

    const verifyOrder = (verifyPasswordless as any).mock.invocationCallOrder[0];
    const bridgeOrder = (openDocmostSession as any).mock.invocationCallOrder[0];
    const navOrder = navigateMock.mock.invocationCallOrder[0];
    expect(verifyOrder).toBeLessThan(bridgeOrder);
    expect(bridgeOrder).toBeLessThan(navOrder);
    // Normal (non-resume) path: the spinner is CLEARED (the redirect-hold only applies to the resume branch).
    expect(result.current.isVerifying).toBe(false);
  });

  it("rolls back (logout) and does NOT navigate if the BFF bridge fails", async () => {
    (openDocmostSession as any).mockRejectedValueOnce(new Error("bridge down"));
    const { result } = renderHook(() => usePasswordless());

    await act(async () => {
      await expect(
        result.current.completeSignIn({ email: "a@b.edu", otp: "123456" }),
      ).rejects.toThrow();
    });

    expect(logout).toHaveBeenCalledTimes(1); // platform session rolled back
    expect(navigateMock).not.toHaveBeenCalled(); // no 401 redirect loop
    expect(result.current.isVerifying).toBe(false); // spinner cleared on the error path (no stuck spinner)
  });

  // INVARIANT (issue #52, PR 48 Round-2 test re-review): when the compensating rollback logout() ITSELF
  // rejects, the `.catch(() => undefined)` swallow (use-passwordless.ts) must keep the ORIGINAL bridge
  // failure — the `stage: "bridge"` sentinel — as the surfaced error, never the rollback error, and must
  // still not navigate. Otherwise a future refactor (or a logout() that stops using Promise.allSettled)
  // could let a rollback error mask the real cause and mislead the interstitial page. Mutation-verified:
  // deleting the `.catch(() => undefined)` makes the rollback rejection propagate → this test goes red.
  it("swallows a rollback-logout() failure and still surfaces the bridge sentinel (no navigate)", async () => {
    (openDocmostSession as any).mockRejectedValueOnce(new Error("bridge down"));
    (logout as any).mockRejectedValueOnce(new Error("rollback logout failed"));
    const { result } = renderHook(() => usePasswordless());

    let caught: any;
    await act(async () => {
      caught = await result.current
        .completeSignIn({ email: "a@b.edu", otp: "123456" })
        .then(
          () => {
            throw new Error("completeSignIn should have rejected");
          },
          (e) => e,
        );
    });

    // The original bridge sentinel wins — NOT the "rollback logout failed" error:
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe("session-bridge-failed");
    expect(caught.stage).toBe("bridge");
    expect(logout).toHaveBeenCalledTimes(1); // rollback attempted exactly once
    expect(navigateMock).not.toHaveBeenCalled(); // still no navigation
  });
});

// #302 — when sign-in began from inside an MCP OAuth flow, the platform returns `resume: true` on verify.
// The hook must then FULL-PAGE navigate back to /oauth/authorize (a platform route React-Router can't reach),
// NOT SPA-navigate home. The Docmost bridge is best-effort here and its failure must NOT log out — the OAuth
// consent needs only the platform session, and a rollback would wipe the very session the resume depends on.
describe("usePasswordless().completeSignIn — OAuth resume (#302)", () => {
  // jsdom's window.location.assign is non-configurable, so stub the whole location object for these tests
  // (the resume path only reads window.location.assign) and restore it afterwards.
  const realLocation = window.location;
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    assign = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        href: "http://localhost:5173/login",
        origin: "http://localhost:5173",
        pathname: "/login",
        search: "",
        hash: "",
        assign,
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: realLocation,
    });
  });

  it("on resume: bridges best-effort, then FULL-PAGE navigates to /oauth/authorize (never SPA navigate)", async () => {
    (verifyPasswordless as any).mockResolvedValueOnce({
      id: "u1",
      email: "a@b.edu",
      workspaceId: "ws",
      resume: true,
    });
    const { result } = renderHook(() => usePasswordless());

    await act(async () => {
      await result.current.completeSignIn({ email: "a@b.edu", otp: "123456" });
    });

    expect(openDocmostSession).toHaveBeenCalledTimes(1); // best-effort so later same-browser wiki use works
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith("/oauth/authorize"); // a CONSTANT same-origin platform route (no open redirect)
    expect(navigateMock).not.toHaveBeenCalled(); // NOT a client-side SPA navigate (would 404 on a platform route)
    expect(logout).not.toHaveBeenCalled();
    // the bridge runs before the resume navigation
    expect(
      (openDocmostSession as any).mock.invocationCallOrder[0],
    ).toBeLessThan(assign.mock.invocationCallOrder[0]);
    // The spinner stays UP through the full-page redirect (never re-enable the button mid-nav → no double-submit).
    expect(result.current.isVerifying).toBe(true);
  });

  it("on resume: a bridge FAILURE is non-fatal — still resumes /oauth/authorize and does NOT logout (platform session preserved)", async () => {
    (verifyPasswordless as any).mockResolvedValueOnce({
      id: "u1",
      email: "a@b.edu",
      workspaceId: "ws",
      resume: true,
    });
    (openDocmostSession as any).mockRejectedValueOnce(new Error("bridge down"));
    const { result } = renderHook(() => usePasswordless());

    await act(async () => {
      // Must NOT throw — the resume tolerates a bridge outage.
      await result.current.completeSignIn({ email: "a@b.edu", otp: "123456" });
    });

    expect(logout).not.toHaveBeenCalled(); // never wipe the platform session the OAuth resume needs
    expect(assign).toHaveBeenCalledWith("/oauth/authorize"); // resume completes on the platform session alone
    expect(navigateMock).not.toHaveBeenCalled();
    expect(result.current.isVerifying).toBe(true); // spinner held through the redirect even on a bridge failure
  });
});

// #797 — a first self-service sign-in: the platform reports `provisioned: true` once, and the hook shows a one-time,
// sticky notice (the navigation swaps the page under it). Neutral text only: the fork carries no institution strings.
describe("usePasswordless().completeSignIn — first self-service sign-in notice (#797)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("provisioned: true → one sticky notice, shown after the bridge and before navigating", async () => {
    (verifyPasswordless as any).mockResolvedValueOnce({
      id: "u1",
      email: "a@b.edu",
      workspaceId: "ws",
      provisioned: true,
    });
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.completeSignIn({ token: "raw-link-token" });
    });
    expect(notifications.show).toHaveBeenCalledTimes(1);
    const shown = (notifications.show as any).mock.calls[0][0];
    expect(shown).toMatchObject({
      id: "account-provisioned",
      title: "Your account is ready",
      autoClose: false,
    });
    expect(shown.message).toMatch(/basic access/i);
    // Neutral: no address, domain or institution name in the notice.
    expect(JSON.stringify(shown)).not.toMatch(/@|\.edu|\.org/i);
    const bridgeOrder = (openDocmostSession as any).mock.invocationCallOrder[0];
    const noticeOrder = (notifications.show as any).mock.invocationCallOrder[0];
    expect(bridgeOrder).toBeLessThan(noticeOrder);
    expect(noticeOrder).toBeLessThan(navigateMock.mock.invocationCallOrder[0]);
  });

  it.each([undefined, false])(
    "provisioned: %s → no notice (an ordinary sign-in)",
    async (provisioned) => {
      (verifyPasswordless as any).mockResolvedValueOnce({
        id: "u1",
        email: "a@b.edu",
        workspaceId: "ws",
        provisioned,
      });
      const { result } = renderHook(() => usePasswordless());
      await act(async () => {
        await result.current.completeSignIn({ token: "raw-link-token" });
      });
      expect(notifications.show).not.toHaveBeenCalled();
      expect(navigateMock).toHaveBeenCalledTimes(1);
    },
  );

  it("no notice when the bridge fails (the sign-in was rolled back)", async () => {
    (verifyPasswordless as any).mockResolvedValueOnce({
      id: "u1",
      email: "a@b.edu",
      workspaceId: "ws",
      provisioned: true,
    });
    (openDocmostSession as any).mockRejectedValueOnce(new Error("bridge down"));
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await expect(
        result.current.completeSignIn({ token: "raw-link-token" }),
      ).rejects.toThrow();
    });
    expect(notifications.show).not.toHaveBeenCalled();
  });
});

// #815 — a throttled request is not an outage. The 429 says so and names the wait the response gives (Retry-After);
// anything else keeps the "couldn't send" text. Either way requestEmail resolves false (it never claims a send).
describe("usePasswordless().requestEmail — a 429 says to wait (#815)", () => {
  beforeEach(() => vi.clearAllMocks());

  const http = (status: number, headers: Record<string, string> = {}) =>
    Object.assign(new Error(`HTTP ${status}`), {
      isAxiosError: true,
      response: { status, headers, data: {} },
    });

  it("429 without Retry-After → the honest 'wait a few minutes' text, and false", async () => {
    (requestPasswordless as any).mockRejectedValueOnce(http(429));
    const { result } = renderHook(() => usePasswordless());
    let sent: boolean | undefined;
    await act(async () => {
      sent = await result.current.requestEmail("a@b.edu");
    });
    expect(sent).toBe(false);
    expect((notifications.show as any).mock.calls[0][0].message).toBe(
      "Too many requests. Wait a few minutes, then try again.",
    );
  });

  it("429 with Retry-After → names that wait, and hands it to the page (onRetryAfter)", async () => {
    (requestPasswordless as any).mockRejectedValueOnce(
      http(429, { "retry-after": "60" }),
    );
    const { result } = renderHook(() => usePasswordless());
    const onRetryAfter = vi.fn();
    await act(async () => {
      await result.current.requestEmail("a@b.edu", { onRetryAfter });
    });
    expect(onRetryAfter).toHaveBeenCalledWith(60);
    // This file's `t` stub returns the key, so the seconds-variant key is what proves Retry-After was read.
    expect((notifications.show as any).mock.calls[0][0].message).toBe(
      "Too many requests. Wait {{seconds}} seconds, then try again.",
    );
  });

  it("a non-429 failure keeps the outage text (positive control)", async () => {
    (requestPasswordless as any).mockRejectedValueOnce(http(503));
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.requestEmail("a@b.edu");
    });
    expect((notifications.show as any).mock.calls[0][0].message).toMatch(
      /couldn't send a sign-in email/,
    );
  });
});

// #818 — the shared post-verify tail takes a pluggable verifier (a passkey sign-in uses the same order: verify → BFF
// bridge → resume or screen or navigate), and may hold a full-page screen before navigating: the nudge after an email
// sign-in, the reminder after a passkey sign-in. Never on an OAuth resume, and only for a caller that renders them.
describe("usePasswordless().completeSignInWith — pluggable verifier and post-sign-in screens (#818)", () => {
  const realLocation = window.location;
  let assign: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    nudge.platformAuthenticator.mockImplementation(async () => false);
    nudge.dismissed.mockImplementation(() => false);
    assign = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...realLocation,
        href: "http://localhost:5173/login",
        pathname: "/login",
        search: "",
        hash: "",
        assign,
      },
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: realLocation,
    });
  });

  // A verify body (PasskeySignInResponse-shaped); `extra` may carry deliberately malformed members.
  const passkeyRes = (extra: Record<string, unknown> = {}): VerifiedSignIn =>
    ({
      id: "u1",
      email: "a@b.edu",
      workspaceId: "ws",
      ...extra,
    }) as VerifiedSignIn;

  it("calls the verifier synchronously (before its first await), then bridge, then navigate", async () => {
    const verify = vi.fn(async () => passkeyRes());
    const { result } = renderHook(() => usePasswordless());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.completeSignInWith(verify, {
        method: "passkey",
      });
      // Safari's gesture rule: the ceremony's fetch must start inside the click's own call stack.
      expect(verify).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await pending;
    });
    expect(verify.mock.invocationCallOrder[0]).toBeLessThan(
      (openDocmostSession as any).mock.invocationCallOrder[0],
    );
    expect(
      (openDocmostSession as any).mock.invocationCallOrder[0],
    ).toBeLessThan(navigateMock.mock.invocationCallOrder[0]);
    expect(verifyPasswordless).not.toHaveBeenCalled();
  });

  it("a refused verifier neither bridges nor navigates, and the error reaches the caller", async () => {
    const refusal = new Error("passkey refused");
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await expect(
        result.current.completeSignInWith(async () => Promise.reject(refusal), {
          method: "passkey",
          screens: true,
        }),
      ).rejects.toBe(refusal);
    });
    expect(openDocmostSession).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(result.current.isVerifying).toBe(false);
  });

  it("a passkey sign-in's bridge failure rolls back exactly like the email path", async () => {
    (openDocmostSession as any).mockRejectedValueOnce(new Error("bridge down"));
    const { result } = renderHook(() => usePasswordless());
    let caught: any;
    await act(async () => {
      caught = await result.current
        .completeSignInWith(
          async () => passkeyRes({ emailConfirmationDueDays: 3 }),
          { method: "passkey", screens: true },
        )
        .catch((e) => e);
    });
    expect(caught.stage).toBe("bridge");
    expect(logout).toHaveBeenCalledTimes(1);
    expect(result.current.postSignIn).toBeNull();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("email sign-in + built-in authenticator + not dismissed → the nudge, after the bridge, instead of navigating", async () => {
    nudge.platformAuthenticator.mockImplementation(async () => true);
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.completeSignIn(
        { email: "a@b.edu", otp: "123456" },
        { screens: true },
      );
    });
    expect(result.current.postSignIn).toEqual({ kind: "nudge" });
    expect(navigateMock).not.toHaveBeenCalled();
    expect(openDocmostSession).toHaveBeenCalledTimes(1);
    // The screen is decided only once the wiki session is open (it would be a lie on a rolled-back sign-in).
    expect(
      (openDocmostSession as any).mock.invocationCallOrder[0],
    ).toBeLessThan(nudge.platformAuthenticator.mock.invocationCallOrder[0]);
    expect(result.current.isVerifying).toBe(false);

    act(() => result.current.continueAfterSignIn());
    expect(result.current.postSignIn).toBeNull();
    expect(navigateMock).toHaveBeenCalledTimes(1);
  });

  it("no nudge when this device said 'Don't ask again', or has no built-in authenticator", async () => {
    nudge.platformAuthenticator.mockImplementation(async () => true);
    nudge.dismissed.mockImplementation(() => true);
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.completeSignIn(
        { email: "a@b.edu", otp: "123456" },
        { screens: true },
      );
    });
    expect(result.current.postSignIn).toBeNull();
    expect(navigateMock).toHaveBeenCalledTimes(1);

    nudge.dismissed.mockImplementation(() => false);
    nudge.platformAuthenticator.mockImplementation(async () => false);
    await act(async () => {
      await result.current.completeSignIn(
        { email: "a@b.edu", otp: "123456" },
        { screens: true },
      );
    });
    expect(result.current.postSignIn).toBeNull();
    expect(navigateMock).toHaveBeenCalledTimes(2);
  });

  it("a built-in-authenticator probe that never answers does not hold the person: navigate after the bound", async () => {
    vi.useFakeTimers();
    nudge.platformAuthenticator.mockImplementation(
      () => new Promise<boolean>(() => {}),
    );
    const { result } = renderHook(() => usePasswordless());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.completeSignIn(
        { email: "a@b.edu", otp: "123456" },
        { screens: true },
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
      await pending;
    });
    expect(result.current.postSignIn).toBeNull();
    expect(navigateMock).toHaveBeenCalledTimes(1);
  });

  it("a caller that renders no screens (the magic-link page) navigates as before, even when the nudge would show", async () => {
    nudge.platformAuthenticator.mockImplementation(async () => true);
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.completeSignIn({ token: "raw-link-token" });
    });
    expect(result.current.postSignIn).toBeNull();
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(nudge.platformAuthenticator).not.toHaveBeenCalled();
  });

  it("nudge:false (a passkey's 90-day email re-confirmation) withholds the nudge and navigates", async () => {
    nudge.platformAuthenticator.mockImplementation(async () => true);
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.completeSignIn(
        { email: "a@b.edu", otp: "123456" },
        { screens: true, nudge: false },
      );
    });
    expect(result.current.postSignIn).toBeNull();
    expect(navigateMock).toHaveBeenCalledTimes(1);
    expect(nudge.platformAuthenticator).not.toHaveBeenCalled();
  });

  it("a passkey sign-in never nudges (it already used a passkey)", async () => {
    nudge.platformAuthenticator.mockImplementation(async () => true);
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.completeSignInWith(async () => passkeyRes(), {
        method: "passkey",
        screens: true,
      });
    });
    expect(result.current.postSignIn).toBeNull();
    expect(navigateMock).toHaveBeenCalledTimes(1);
  });

  it("passkey sign-in with emailConfirmationDueDays → the reminder with those days, not a navigation", async () => {
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.completeSignInWith(
        async () => passkeyRes({ emailConfirmationDueDays: 12 }),
        {
          method: "passkey",
          screens: true,
        },
      );
    });
    expect(result.current.postSignIn).toEqual({
      kind: "reminder",
      daysLeft: 12,
    });
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it.each([0, 31, 1.5, "5", null, -1])(
    "emailConfirmationDueDays %s is not a reminder (outside 1–30 or not an integer)",
    async (days) => {
      const { result } = renderHook(() => usePasswordless());
      await act(async () => {
        await result.current.completeSignInWith(
          async () => passkeyRes({ emailConfirmationDueDays: days }),
          {
            method: "passkey",
            screens: true,
          },
        );
      });
      expect(result.current.postSignIn).toBeNull();
      expect(navigateMock).toHaveBeenCalledTimes(1);
    },
  );

  it("an email sign-in carrying emailConfirmationDueDays is still a nudge question, never a reminder", async () => {
    (verifyPasswordless as any).mockResolvedValueOnce(
      passkeyRes({ emailConfirmationDueDays: 4 }),
    );
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.completeSignIn(
        { email: "a@b.edu", otp: "123456" },
        { screens: true },
      );
    });
    expect(result.current.postSignIn).toBeNull();
  });

  it.each([
    ["nudge", "email" as const, {}],
    ["reminder", "passkey" as const, { emailConfirmationDueDays: 2 }],
  ])(
    "OAuth resume: never the %s screen; full-page resume as before",
    async (_name, method, extra) => {
      nudge.platformAuthenticator.mockImplementation(async () => true);
      const { result } = renderHook(() => usePasswordless());
      await act(async () => {
        await result.current.completeSignInWith(
          async () => passkeyRes({ resume: true, ...extra }),
          {
            method,
            screens: true,
          },
        );
      });
      expect(result.current.postSignIn).toBeNull();
      expect(assign).toHaveBeenCalledWith("/oauth/authorize");
      expect(navigateMock).not.toHaveBeenCalled();
      expect(nudge.platformAuthenticator).not.toHaveBeenCalled();
    },
  );
});

// wiki-v2 #125: a verified sign-in is an identity boundary. It bumps the same-origin identity epoch the console
// watches, right after the verify (before the bridge, so a bridge failure or an OAuth resume still counts), and a
// refused credential changes nothing.
describe("usePasswordless().completeSignInWith — identity epoch (#125)", () => {
  const KEY = "ccc-identity-epoch";
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem(KEY, "before");
  });
  afterEach(() => localStorage.removeItem(KEY));

  it("an email sign-in bumps the epoch", async () => {
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.completeSignIn({ email: "a@b.edu", otp: "123456" });
    });
    expect(localStorage.getItem(KEY)).not.toBe("before");
    expect(localStorage.getItem(KEY)).toBeTruthy();
  });

  it("a passkey sign-in bumps the epoch", async () => {
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await result.current.completeSignInWith(
        async () =>
          ({ id: "u1", email: "a@b.edu", workspaceId: "ws" }) as VerifiedSignIn,
        { method: "passkey" },
      );
    });
    expect(localStorage.getItem(KEY)).not.toBe("before");
  });

  it("a verified sign-in whose bridge fails still bumps (the platform identity changed)", async () => {
    (openDocmostSession as any).mockRejectedValueOnce(new Error("bridge down"));
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await expect(
        result.current.completeSignIn({ email: "a@b.edu", otp: "123456" }),
      ).rejects.toThrow();
    });
    expect(localStorage.getItem(KEY)).not.toBe("before");
  });

  it("a refused credential leaves the epoch alone", async () => {
    const { result } = renderHook(() => usePasswordless());
    await act(async () => {
      await expect(
        result.current.completeSignInWith(
          async () => Promise.reject(new Error("refused")),
          { method: "passkey" },
        ),
      ).rejects.toThrow();
    });
    expect(localStorage.getItem(KEY)).toBe("before");
  });
});
