import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock BOTH axios instances so we can assert exactly which surface each auth op targets.
// The bug in #46 was login/logout resolving to Docmost's ALB-blocked /api/auth/*; these tests
// pin them to the platform surface (/auth/*, /bff/*).
vi.mock("@/lib/platform-client", () => ({
  default: { post: vi.fn(async () => ({ data: {} })) },
}));
vi.mock("@/lib/api-client", () => ({
  default: { post: vi.fn(async () => ({ data: {} })) },
}));
// The advisory platform-admin hint lives here; logout() must clear it. Mock so we can assert the call
// without a real localStorage (and without pulling react-query into this routing test).
vi.mock("@/features/admin-entry/use-platform-admin-context", () => ({
  clearPlatformAdminSeen: vi.fn(),
}));

import api from "@/lib/api-client";
import platformApi from "@/lib/platform-client";
import {
  logout,
  openDocmostSession,
} from "@/features/auth/services/auth-service";
import { clearPlatformAdminSeen } from "@/features/admin-entry/use-platform-admin-context";
import { requestAccess } from "@/features/public/services/public-service";

// NOTE: password login() was removed (passwordless — issue #4); its routing test is gone with it.
// The BFF exchange + logout routing (the load-bearing #46 seam) is still asserted below, and the
// passwordless request/verify routing is covered in features/public/services/public-service.test.ts.
describe("auth-service platform routing (issue #46)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("openDocmostSession() posts to the platform BFF /bff/docmost/session (no body)", async () => {
    await openDocmostSession();
    expect(platformApi.post).toHaveBeenCalledWith("/bff/docmost/session");
    expect(api.post).not.toHaveBeenCalled();
  });

  it("logout() clears BOTH the platform and the Docmost session", async () => {
    await logout();
    // Platform session (__Host-wiki_session) + Redis session revocation:
    expect(platformApi.post).toHaveBeenCalledWith("/auth/logout");
    // Docmost session (authToken) via the ALB-allowed native logout:
    expect(api.post).toHaveBeenCalledWith("/auth/logout");
  });

  it("logout() clears the platform-admin hint (a signed-out browser shows no re-auth affordance)", async () => {
    await logout();
    expect(clearPlatformAdminSeen).toHaveBeenCalled();
  });

  it("logout() still clears the Docmost session when the platform logout fails (allSettled, not all)", async () => {
    // Exact scenario the code guards: an already-expired __Host-wiki_session → platform logout 401s.
    // With Promise.all this would reject and skip the Docmost leg; allSettled must not.
    (platformApi.post as any).mockRejectedValueOnce(Object.assign(new Error("expired session"), { response: { status: 401 } }));
    await expect(logout()).resolves.toBeUndefined(); // does not throw: that session had already ended
    expect(api.post).toHaveBeenCalledWith("/auth/logout"); // Docmost still cleared
  });

  it("wiki-v2 #867: logout() throws unless BOTH requests ended a session (offline, a 5xx, or only one of the two)", async () => {
    const offline = Object.assign(new Error("Network Error"), { response: undefined });
    vi.mocked(platformApi.post).mockRejectedValueOnce(offline);
    vi.mocked(api.post).mockRejectedValueOnce(offline);
    await expect(logout()).rejects.toThrow(/did not end both sessions/);
    vi.mocked(platformApi.post).mockRejectedValueOnce({ response: { status: 503 } }); // the wiki one ended
    await expect(logout()).rejects.toThrow(); // the platform session would re-mint a wiki session
    vi.mocked(api.post).mockRejectedValueOnce({ response: { status: 500 } }); // the platform one ended
    await expect(logout()).rejects.toThrow(); // the wiki token stays live
  });

  it("wiki-v2 #867: a 401 counts as ended (that session was already gone)", async () => {
    vi.mocked(platformApi.post).mockRejectedValueOnce({ response: { status: 401 } });
    await expect(logout()).resolves.toBeUndefined();
    vi.mocked(api.post).mockRejectedValueOnce({ response: { status: 401 } });
    await expect(logout()).resolves.toBeUndefined();
    vi.mocked(platformApi.post).mockRejectedValueOnce({ response: { status: 401 } });
    vi.mocked(api.post).mockRejectedValueOnce({ response: { status: 401 } });
    await expect(logout()).resolves.toBeUndefined();
  });

  it("requestAccess() still targets the platform /auth/register (email-only, passwordless)", async () => {
    await requestAccess({ email: "new@example.edu" });
    expect(platformApi.post).toHaveBeenCalledWith("/auth/register", {
      email: "new@example.edu",
    });
  });

  // BOUNDARY INVARIANT (issue #46 Layer 1 — generalizes the per-op routing checks above). The ALB denies
  // /api/auth/* except `docmost_auth_allow_paths` (infra/terraform/locals.tf): collab-token + logout. The
  // stock `api` instance has baseURL "/api", so api.post("/auth/<x>") resolves to /api/auth/<x>; any
  // load-bearing auth op that lands on a NON-allow-listed path 403s in prod (exactly the #46 break). This
  // asserts that across the platform-owned session/registration ops, EVERY call made on the stock `api`
  // instance stays inside the ALB allow-list, and the platform-owned ops actually reach the platform
  // surface (/bff/*, /auth/*). Re-routing any of them back onto `api` toward a blocked path turns this red.
  it("keeps every stock-api auth call inside the ALB allow-list; session/registration ops hit the platform", async () => {
    // Paths resolved on the `api` (/api-prefixed) instance that the ALB allows through to Docmost:
    const ALB_ALLOWLISTED = new Set(["/auth/logout", "/auth/collab-token"]);

    await openDocmostSession();
    await logout();
    await requestAccess({ email: "x@example.edu" });

    // No platform-owned op may hit an ALB-blocked /api/auth/* path:
    for (const call of (api.post as any).mock.calls) {
      expect(ALB_ALLOWLISTED.has(call[0])).toBe(true);
    }
    // ...and the session/registration ops must actually reach the platform surface:
    expect(platformApi.post).toHaveBeenCalledWith("/bff/docmost/session");
    expect(platformApi.post).toHaveBeenCalledWith("/auth/register", {
      email: "x@example.edu",
    });
  });
});

// wiki-v2 #125: a sign-out is an identity boundary for the admin console (same origin), which reloads when the
// identity epoch changes. It changes whenever the PLATFORM session ended (the console's identity), even when the wiki
// leg failed and logout() throws; a sign-out that ended no platform session leaves it alone.
describe("logout() bumps the identity epoch (#125)", () => {
  const KEY = "ccc-identity-epoch";
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.setItem(KEY, "before");
  });

  it("both sessions ended: bumped", async () => {
    await logout();
    expect(localStorage.getItem(KEY)).not.toBe("before");
  });

  it("the platform session ended (401 counts) but the wiki leg failed: bumped, and still throws", async () => {
    vi.mocked(platformApi.post).mockRejectedValueOnce({ response: { status: 401 } });
    vi.mocked(api.post).mockRejectedValueOnce({ response: { status: 500 } });
    await expect(logout()).rejects.toThrow();
    expect(localStorage.getItem(KEY)).not.toBe("before");
  });

  it("the platform session did not end: not bumped", async () => {
    vi.mocked(platformApi.post).mockRejectedValueOnce({ response: { status: 503 } });
    await expect(logout()).rejects.toThrow();
    expect(localStorage.getItem(KEY)).toBe("before");
  });
});
