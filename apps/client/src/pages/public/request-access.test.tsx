import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router-dom";

/**
 * Regression suite for the request-access page hardening (GitHub #29) — NOT upstream Docmost code.
 *
 * Pins: (1) the success feedback is a single inline `role="status"` Alert with NO toast; (2) a submit
 * failure surfaces as an inline, form-associated `role="alert"` Alert (reaches screen readers) with NO
 * toast; (3) there is NO timed redirect after success: the visitor leaves through a sign-in link, and focus
 * moves to the confirmation (WCAG 2.2.1 / 3.2.5).
 */

const requestAccess = vi.fn();
const navigate = vi.fn();
const notificationsShow = vi.fn();

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock("react-helmet-async", () => ({ Helmet: () => null }));
vi.mock("@/lib/config.ts", () => ({ getAppName: () => "Wiki" }));
vi.mock("@/features/public/components/public-shell.tsx", () => ({
  PublicShell: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("@/features/public/services/public-service.ts", () => ({
  requestAccess: (...args: unknown[]) => requestAccess(...args),
}));
// The page must NOT fire a toast; this spy would catch a regression that re-introduces one.
vi.mock("@mantine/notifications", () => ({
  notifications: { show: notificationsShow },
}));
vi.mock("react-router-dom", async (orig) => {
  const actual = await orig<typeof import("react-router-dom")>();
  return { ...actual, useNavigate: () => navigate };
});

import RequestAccess from "./request-access";
import APP_ROUTE from "@/lib/app-route.ts";

const SUCCESS_MSG =
  "Access requested. Your account is pending administrator approval and cannot sign in yet.";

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

beforeEach(() => {
  requestAccess.mockReset();
  navigate.mockReset();
  notificationsShow.mockReset();
});

function renderPage() {
  return render(
    <MantineProvider>
      <MemoryRouter initialEntries={["/request-access"]}>
        <RequestAccess />
      </MemoryRouter>
    </MantineProvider>,
  );
}

const typeEmail = (value = "user@example.edu") =>
  fireEvent.change(screen.getByLabelText(/email/i), { target: { value } });
const submit = () =>
  screen.getByRole("button", { name: /request access/i });

// Fire the submit and flush the awaited requestAccess promise + resulting state/effect.
async function submitAndFlush() {
  await act(async () => {
    fireEvent.click(submit());
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("RequestAccess — feedback is accessible and single-channel (#29)", () => {
  it("shows one inline role=status Alert on success and fires NO toast", async () => {
    requestAccess.mockResolvedValueOnce({ message: SUCCESS_MSG });
    renderPage();
    typeEmail();
    await submitAndFlush();

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain(SUCCESS_MSG);
    expect(notificationsShow).not.toHaveBeenCalled();
  });

  it("shows an inline role=alert Alert on submit failure (reaches SRs) and fires NO toast", async () => {
    requestAccess.mockRejectedValueOnce(new Error("network"));
    renderPage();
    typeEmail();
    await submitAndFlush();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/couldn't submit your request/i);
    expect(notificationsShow).not.toHaveBeenCalled();
    // failure keeps the form (does not flip to the success state)
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("RequestAccess — no timed context change after success (WCAG 2.2.1 / 3.2.5)", () => {
  it("never navigates on its own, however long the visitor waits", async () => {
    vi.useFakeTimers();
    try {
      requestAccess.mockResolvedValueOnce({ message: SUCCESS_MSG });
      renderPage();
      typeEmail();
      await submitAndFlush();
      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      expect(navigate).not.toHaveBeenCalled();
      expect(screen.getByRole("status").textContent).toContain(SUCCESS_MSG);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers a sign-in link to the login route", async () => {
    requestAccess.mockResolvedValueOnce({ message: SUCCESS_MSG });
    renderPage();
    typeEmail();
    await submitAndFlush();
    const link = await screen.findByRole("link", { name: "Go to sign in" });
    expect(link.getAttribute("href")).toBe(APP_ROUTE.AUTH.LOGIN);
    expect(screen.getByRole("status").contains(link)).toBe(true);
  });

  it("moves focus to the confirmation Alert when it renders", async () => {
    requestAccess.mockResolvedValueOnce({ message: SUCCESS_MSG });
    renderPage();
    typeEmail();
    await submitAndFlush();
    const status = await screen.findByRole("status");
    expect(status.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(status);
  });

  it("still shows the confirmation when the server message is empty", async () => {
    requestAccess.mockResolvedValueOnce({ message: "" });
    renderPage();
    typeEmail();
    await submitAndFlush();
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Request submitted");
    expect(status.textContent).toMatch(/An administrator will review it/);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
