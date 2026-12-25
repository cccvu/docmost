import React from "react";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";

/**
 * THE Safe-Links invariant guard (issue #4). The link-fallback landing page (`/login/verify`) must NEVER consume the token
 * on mount — VUIT Defender/Proofpoint executes landing-page JS, so an auto-submit would let a scanner
 * redeem the single-use token before the human.
 * If someone adds a `useEffect` that submits on mount, THIS test fails. Do not weaken it.
 *
 * AND the fragment invariant (issue #319). The token arrives in the URL FRAGMENT, which the browser
 * never puts on the wire, because the ALB access log records the full request line with no redaction
 * available and lives in an AWS account shared with other VUIT projects. The last case below is the
 * one that matters: a `?token=` query string must be IGNORED, not honoured as a fallback — a fallback
 * would keep the leak alive for anyone who re-introduced the old URL shape. Do not weaken it either.
 */

const completeSignIn = vi.fn(async () => {});

let verifying = false;
const translated: string[] = [];

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string) => {
      translated.push(k);
      return k;
    },
  }),
  // Renders the key with each `<tag>text</tag>` replaced by its component, the way the real one does.
  Trans: ({
    i18nKey,
    components,
  }: {
    i18nKey: string;
    components: Record<string, React.ReactElement>;
  }) => {
    const parts = i18nKey.split(/(<\w+>.*?<\/\w+>)/);
    return (
      <>
        {parts.map((part, i) => {
          const m = /^<(\w+)>(.*)<\/\w+>$/.exec(part);
          return m ? React.cloneElement(components[m[1]], { key: i }, m[2]) : part;
        })}
      </>
    );
  },
}));
vi.mock("react-helmet-async", () => ({ Helmet: () => null }));
vi.mock("@/features/public/components/public-shell.tsx", () => ({
  PublicShell: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("@/features/public/hooks/use-passwordless.ts", () => ({
  usePasswordless: () => ({ completeSignIn, isVerifying: verifying }),
}));

import PasswordlessVerify from "./passwordless-verify";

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
});

/** Exposes the router's current location, the one source of truth the page reads AND writes. */
function LocationProbe() {
  const loc = useLocation();
  return (
    <div data-testid="loc" data-hash={loc.hash} data-state={JSON.stringify(loc.state)}>
      {loc.pathname + loc.search + loc.hash}
    </div>
  );
}

function renderAt(url: string | { pathname: string; hash: string; state?: unknown }) {
  return render(
    <MantineProvider>
      <MemoryRouter initialEntries={[url]}>
        <PasswordlessVerify />
        <LocationProbe />
      </MemoryRouter>
    </MantineProvider>,
  );
}

/**
 * Renders the page AND a control that navigates to another fragment on the SAME path. That is what a browser
 * does when a user opens a second sign-in email in a tab already sitting on this page: only the fragment
 * changes, so it is a same-document navigation and this component never remounts.
 */
function NavTo({ to }: { to: string }) {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(to)}>
      open another link
    </button>
  );
}

/** The browser's Back button. */
function Back() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(-1)}>
      back
    </button>
  );
}

function renderWithFragmentNav(url: string, next: string) {
  return render(
    <MantineProvider>
      <MemoryRouter initialEntries={[url]}>
        <PasswordlessVerify />
        <NavTo to={next} />
      </MemoryRouter>
    </MantineProvider>,
  );
}

describe("PasswordlessVerify — no auto-submit (Safe-Links defense)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Tests below deliberately seed the real address bar; reset it so a fragment cannot leak sideways.
    window.history.replaceState(null, "", "/");
  });

  it("does NOT consume the token on mount", async () => {
    renderAt("/login/verify#token=raw-link-token");
    // Give any (forbidden) effect a chance to fire.
    await new Promise((r) => setTimeout(r, 20));
    expect(completeSignIn).not.toHaveBeenCalled();
    // The explicit affordance is present instead.
    expect(
      screen.getByRole("button", { name: /complete sign-in/i }),
    ).toBeTruthy();
  });

  it("consumes the token ONLY when the human clicks the button", async () => {
    renderAt("/login/verify#token=raw-link-token");
    fireEvent.click(screen.getByRole("button", { name: /complete sign-in/i }));
    await waitFor(() =>
      expect(completeSignIn).toHaveBeenCalledWith({ token: "raw-link-token" }),
    );
    expect(completeSignIn).toHaveBeenCalledTimes(1);
  });

  it("shows a 'link incomplete' notice and never consumes when the token is missing", async () => {
    renderAt("/login/verify");
    await new Promise((r) => setTimeout(r, 20));
    expect(completeSignIn).not.toHaveBeenCalled();
    expect(screen.getByRole("group")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /complete sign-in/i }),
    ).toBeNull();
  });

  it("the missing-token notice points at a new email, never at a code (a link-only email carries none)", () => {
    renderAt("/login/verify");
    const alert = screen.getByRole("group");
    expect(alert.textContent).toMatch(/request a new sign-in email/i);
    expect(alert.textContent).not.toMatch(/already have a code|contains a sign-in code/i);
    expect(
      within(alert)
        .getByRole("link", { name: /sign-in page/i })
        .getAttribute("href"),
    ).toBe("/login");
  });
});

describe("PasswordlessVerify — the token comes from the FRAGMENT only (issue #319)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("IGNORES a ?token= query string — no query-string fallback exists", async () => {
    // Put the query on BOTH readable surfaces: the router entry (what `useSearchParams` /
    // `useLocation().search` see) and jsdom's own address bar (what `window.location.search` sees).
    // Either one alone leaves the other fallback shape undetected — a vacuous guard.
    window.history.replaceState(null, "", "/login/verify?token=raw-link-token");
    renderAt("/login/verify?token=raw-link-token");
    await new Promise((r) => setTimeout(r, 20));
    expect(completeSignIn).not.toHaveBeenCalled();
    // Same branch as a missing token: the notice, and no affordance to redeem.
    expect(screen.getByRole("group")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /complete sign-in/i }),
    ).toBeNull();
  });

  it("reads the token when a query string is ALSO present (fragment wins, query is inert)", async () => {
    renderAt("/login/verify?next=%2Fhome#token=raw-link-token");
    fireEvent.click(screen.getByRole("button", { name: /complete sign-in/i }));
    await waitFor(() =>
      expect(completeSignIn).toHaveBeenCalledWith({ token: "raw-link-token" }),
    );
  });

  it("re-reads the fragment on a SAME-DOCUMENT navigation (a second link opened in the same tab)", async () => {
    // A first-render-only capture would keep redeeming the FIRST token, so the user would get "invalid,
    // expired, or already used" on a link that is none of those. A unit test that only ever mounts the
    // page cannot see this — the component is never remounted by a fragment change.
    renderWithFragmentNav(
      "/login/verify#token=first-token",
      "/login/verify#token=second-token",
    );
    fireEvent.click(screen.getByRole("button", { name: /open another link/i }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /complete sign-in/i }),
      ).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: /complete sign-in/i }));
    await waitFor(() =>
      expect(completeSignIn).toHaveBeenCalledWith({ token: "second-token" }),
    );
    expect(completeSignIn).toHaveBeenCalledTimes(1);
  });

  it("does NOT consume on a fragment navigation — only the click still redeems", async () => {
    // The re-read is an effect, and effects are exactly what the Safe-Links guard forbids submitting from.
    renderWithFragmentNav(
      "/login/verify#token=first-token",
      "/login/verify#token=second-token",
    );
    fireEvent.click(screen.getByRole("button", { name: /open another link/i }));
    await new Promise((r) => setTimeout(r, 20));
    expect(completeSignIn).not.toHaveBeenCalled();
  });

  it("drops the fragment through the router when the human redeems it, never through window.history", async () => {
    const replaceState = vi.spyOn(window.history, "replaceState");
    renderAt("/login/verify#token=raw-link-token");
    // Not on mount: until the click this URL is the only copy the user holds, and a reload must work.
    expect(screen.getByTestId("loc").getAttribute("data-hash")).toBe(
      "#token=raw-link-token",
    );
    fireEvent.click(screen.getByRole("button", { name: /complete sign-in/i }));
    await waitFor(() => expect(completeSignIn).toHaveBeenCalledTimes(1));
    // Assert the OUTCOME in the router's own location: this is what the page reads from.
    await waitFor(() =>
      expect(screen.getByTestId("loc").textContent).toBe("/login/verify"),
    );
    // One owner for the location: the page does not also write behind the router's back.
    expect(replaceState).not.toHaveBeenCalled();
    replaceState.mockRestore();
  });

  it("REPLACES the token's history entry, so the token is not one Back away after the redeem", async () => {
    render(
      <MantineProvider>
        <MemoryRouter
          initialEntries={["/before", "/login/verify#token=raw-link-token"]}
          initialIndex={1}
        >
          <PasswordlessVerify />
          <LocationProbe />
          <Back />
        </MemoryRouter>
      </MantineProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /complete sign-in/i }));
    await waitFor(() => expect(completeSignIn).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("loc").textContent).toBe("/login/verify"),
    );

    fireEvent.click(screen.getByRole("button", { name: /^back$/i }));
    await waitFor(() =>
      expect(screen.getByTestId("loc").textContent).toBe("/before"),
    );
  });

  it("keeps the history entry's own state when it drops the fragment", async () => {
    renderAt({
      pathname: "/login/verify",
      hash: "#token=raw-link-token",
      state: { from: "somewhere" },
    });
    fireEvent.click(screen.getByRole("button", { name: /complete sign-in/i }));
    await waitFor(() => expect(completeSignIn).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("loc").getAttribute("data-hash")).toBe(""),
    );
    expect(screen.getByTestId("loc").getAttribute("data-state")).toBe(
      JSON.stringify({ from: "somewhere" }),
    );
  });

  it("PUTS THE FRAGMENT BACK when the redeem fails — a failed attempt consumes nothing", async () => {
    // A 5xx or a dropped connection leaves the token LIVE. Stripping it at click time and not restoring
    // it would destroy the user's only copy, so a reload after a transient blip would say "Link
    // incomplete" about a perfectly good link.
    completeSignIn.mockRejectedValueOnce(new Error("network"));

    renderAt("/login/verify#token=raw-link-token");
    fireEvent.click(screen.getByRole("button", { name: /complete sign-in/i }));
    await waitFor(() => expect(completeSignIn).toHaveBeenCalledTimes(1));

    await waitFor(() =>
      expect(screen.getByTestId("loc").getAttribute("data-hash")).toBe(
        "#token=raw-link-token",
      ),
    );
    // ...and the page is still usable: the retry button is there, because `token` lives in React state.
    expect(
      screen.getByRole("button", { name: /complete sign-in/i }),
    ).toBeTruthy();
  });

  it("NEVER CLEARS a captured token when a later navigation has no fragment", async () => {
    // The re-read effect guards on `next &&` precisely so onComplete's own fragment blanking cannot race
    // it to zero. Drop that guard and this test fails: the button disappears mid-flow and the user is
    // told their link is incomplete while holding a live token.
    renderWithFragmentNav(
      "/login/verify#token=raw-link-token",
      "/login/verify",
    );
    fireEvent.click(screen.getByRole("button", { name: /open another link/i }));
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.queryByText(/Link incomplete/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /complete sign-in/i }));
    await waitFor(() => expect(completeSignIn).toHaveBeenCalledTimes(1));
    expect(completeSignIn).toHaveBeenCalledWith({ token: "raw-link-token" });
  });
});

describe("PasswordlessVerify — assistive technology", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    verifying = false;
  });

  it("moves focus to the missing-token notice instead of relying on a first-paint role=alert", () => {
    renderAt("/login/verify");
    const notice = screen.getByRole("group");
    expect(document.activeElement).toBe(notice);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("marks the redeem button busy and announces it in an always-mounted status region", () => {
    renderAt("/login/verify#token=raw-link-token");
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    expect(
      screen
        .getByRole("button", { name: /complete sign-in/i })
        .getAttribute("aria-busy"),
    ).toBe("false");
    cleanup();

    verifying = true;
    renderAt("/login/verify#token=raw-link-token");
    expect(screen.getByRole("status").textContent).toMatch(/signing you in/i);
    expect(
      screen.getByRole("button", { name: /complete sign-in/i }).getAttribute("aria-busy"),
    ).toBe("true");
  });

  it("renders the missing-token sentence as one unit with the link inside it", () => {
    translated.length = 0;
    renderAt("/login/verify");
    const notice = screen.getByRole("group");
    expect(notice.textContent).toContain(
      "Open the sign-in page and request a new sign-in email.",
    );
    // No fragment of the sentence is translated on its own around the link.
    expect(translated.filter((k) => /sign-in page|^ and request|Open the $/.test(k))).toEqual([]);
  });
});

describe("PasswordlessVerify — what a failed redeem says", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    verifying = false;
  });

  const http = (status?: number) =>
    Object.assign(new Error("failed"), {
      isAxiosError: true,
      response: status === undefined ? undefined : { status, headers: {}, data: {} },
    });

  async function redeem(failure: Error) {
    completeSignIn.mockRejectedValueOnce(failure);
    renderAt("/login/verify#token=raw-link-token");
    fireEvent.click(screen.getByRole("button", { name: /complete sign-in/i }));
    return (await screen.findByRole("alert")).textContent;
  }

  it.each([
    ["a 500", http(500)],
    ["a 503", http(503)],
    ["no response", http()],
  ])("%s says try again, never that the link is bad", async (_name, failure) => {
    const text = await redeem(failure);
    expect(text).toContain("Temporarily unavailable, try again.");
    expect(text).not.toContain("invalid");
    expect(screen.getByRole("button", { name: /complete sign-in/i })).toBeTruthy();
  });

  it.each([
    ["an invalid or expired link (401)", http(401)],
    ["a used link (409)", http(409)],
  ])("%s says to request a new one", async (_name, failure) => {
    expect(await redeem(failure)).toContain(
      "This sign-in link is invalid, expired, or already used. Please request a new one.",
    );
  });

  it("a rate limit (429) says to wait and keeps the live link: fragment restored, button still there", async () => {
    const text = await redeem(http(429));
    expect(text).toContain("Too many requests.");
    expect(text).not.toContain("invalid");
    await waitFor(() =>
      expect(screen.getByTestId("loc").getAttribute("data-hash")).toBe(
        "#token=raw-link-token",
      ),
    );
    expect(screen.getByRole("button", { name: /complete sign-in/i })).toBeTruthy();
  });

  it("a session failure after the redeem (the token is spent) says to request a new sign-in link", async () => {
    const failure = Object.assign(new Error("session-bridge-failed"), { stage: "bridge" });
    expect(await redeem(failure)).toContain(
      "You're verified, but we couldn't open your workspace session. Request a new sign-in link to try again.",
    );
  });

  it("a session failure withdraws the spent token: no fragment restored, no redeem button, sign-in link is the way on", async () => {
    const failure = Object.assign(new Error("session-bridge-failed"), { stage: "bridge" });
    await redeem(failure);
    // The link-button appears only once the catch has run, so the fragment check below sees its final state.
    const way = await screen.findByRole("link", { name: /back to sign in/i });
    expect(screen.getByTestId("loc").getAttribute("data-hash")).toBe("");
    expect(screen.queryByRole("button", { name: /complete sign-in/i })).toBeNull();
    expect(way.getAttribute("href")).toBe("/login");
    // One way forward, and it has focus (the withdrawn button had it).
    expect(screen.getAllByRole("link", { name: /back to sign in/i })).toHaveLength(1);
    expect(within(screen.getByRole("alert")).queryByRole("link")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(way));
    // The "click below" prompt no longer describes the page.
    expect(screen.queryByText("For your security, click below to finish signing in.")).toBeNull();
    expect(completeSignIn).toHaveBeenCalledTimes(1);
  });

  it("a fresh link opened after a session failure brings the redeem button back, and it redeems the NEW token", async () => {
    completeSignIn.mockRejectedValueOnce(
      Object.assign(new Error("session-bridge-failed"), { stage: "bridge" }),
    );
    renderWithFragmentNav(
      "/login/verify#token=first-token",
      "/login/verify#token=second-token",
    );
    fireEvent.click(screen.getByRole("button", { name: /complete sign-in/i }));
    await screen.findByRole("link", { name: /back to sign in/i });
    expect(screen.queryByRole("button", { name: /complete sign-in/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /open another link/i }));
    const button = await screen.findByRole("button", { name: /complete sign-in/i });
    expect(screen.getByText("For your security, click below to finish signing in.")).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() => expect(completeSignIn).toHaveBeenCalledTimes(2));
    expect(completeSignIn).toHaveBeenLastCalledWith({ token: "second-token" });
  });
});
