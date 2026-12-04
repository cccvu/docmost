import { describe, it, expect, beforeAll, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { Container, MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";

/**
 * Landmark regression for the public shell (GitHub #29) — NOT upstream Docmost code.
 *
 * The footer must be a page-level `contentinfo` landmark, i.e. rendered OUTSIDE <main>. Passing it via
 * PublicShell's `footer` slot (a sibling of AppShell.Main) is what makes that true; a <footer> nested
 * inside <main> is exposed as a generic element instead. This pins the structure.
 */

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock("@/features/workspace/queries/workspace-query.ts", () => ({
  useWorkspacePublicDataQuery: () => ({ data: undefined }),
}));
vi.mock("@/components/theme-toggle.tsx", () => ({ ThemeToggle: () => null }));
vi.mock("@/components/ui/skip-to-main.tsx", () => ({
  SkipToMain: () => null,
  MAIN_CONTENT_ID: "main-content",
}));
vi.mock("@/features/brand/brand-logo.tsx", () => ({ Brand: () => null }));
vi.mock("./public-auth-buttons.tsx", () => ({ PublicAuthButtons: () => null }));
vi.mock("@/lib/config.ts", () => ({ getAppName: () => "Wiki" }));
vi.mock("@/features/layout/layout-tokens.ts", () => ({ HEADER_HEIGHT: 60 }));
// wiki-v2 #939: the announcement hook needs a QueryClient this test does not provide; the strip and the header
// height are covered by features/announcements/announcement-shell-mounts.test.tsx.
vi.mock("@/features/announcements/use-announcement.ts", () => ({
  useAnnouncement: () => ({ visible: false }),
  shellHeaderHeight: () => 60,
}));
vi.mock("@/features/announcements/announcement-banner.tsx", () => ({
  AnnouncementBanner: () => null,
}));
// Error404 sets the document title.
vi.mock("react-helmet-async", () => ({ Helmet: () => null }));

import { PublicShell } from "./public-shell";
import { SOURCE_CODE_FOOTER_HEIGHT, SourceCodeLink } from "./source-code-link";
import { SOURCE_CODE_URL } from "../source-offer";
import { Error404 } from "@/components/ui/error-404";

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

const DEFAULT_FOOTER = <Container component="footer">© 2026 Wiki</Container>;

// `null` = pass no footer at all (the sign-in pages).
function renderShell(
  footer: ReactNode | null = DEFAULT_FOOTER,
  body: ReactNode = <p>body content</p>,
) {
  return render(
    <MantineProvider>
      <MemoryRouter>
        <PublicShell {...(footer === null ? {} : { footer })}>
          {body}
        </PublicShell>
      </MemoryRouter>
    </MantineProvider>,
  );
}

const sourceLinks = () => screen.queryAllByRole("link", { name: /^Source code/ });

describe("PublicShell — footer is a contentinfo landmark (#29)", () => {
  it("exposes the footer slot as a `contentinfo` landmark rendered OUTSIDE <main>", () => {
    renderShell();
    const footer = screen.getByRole("contentinfo");
    expect(footer.textContent).toContain("© 2026 Wiki");
    const main = document.querySelector("main");
    expect(main).not.toBeNull();
    // the landmark must NOT be nested inside <main> (that would demote it to a generic element)
    expect(main?.contains(footer)).toBe(false);
  });
});

// wiki-v2 #973: the AGPL §13 source offer on every page that uses the shell (sign-in, verify, request-access).
describe("PublicShell — the source offer footer (#973)", () => {
  it("with no footer passed, renders the offer in a `contentinfo` landmark outside <main>", () => {
    renderShell(null);
    const footer = screen.getByRole("contentinfo");
    const links = sourceLinks();
    expect(links).toHaveLength(1);
    expect(footer.contains(links[0])).toBe(true);
    expect(document.querySelector("main")?.contains(footer)).toBe(false);
    expect(links[0].getAttribute("href")).toBe(SOURCE_CODE_URL);
    expect(links[0].getAttribute("target")).toBe("_blank");
    expect(links[0].getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("with the default footer, <main> leaves the footer bar's height of the first screen free", () => {
    renderShell(null);
    // The browser check proves the result (the link on the first screen at 1280x800 and 375x667); this pins the wiring.
    expect(document.querySelector("main")?.style.minHeight).toBe(
      `calc(100dvh - ${SOURCE_CODE_FOOTER_HEIGHT}px)`,
    );
  });

  it("a page passing its own footer (the landing) keeps the stock <main> min-height", () => {
    renderShell();
    expect(document.querySelector("main")?.style.minHeight).toBe("");
  });

  it("a footer passed in replaces the default, so the offer is never doubled", () => {
    renderShell(
      <Container component="footer">
        <SourceCodeLink />
      </Container>,
    );
    expect(sourceLinks()).toHaveLength(1);
    expect(screen.getAllByRole("contentinfo")).toHaveLength(1);
  });

  // wiki-v2 #986: any falsy footer (e.g. `footer={cond && <X />}` with cond false) means "none passed", so the offer
  // still renders.
  it("footer={false} still renders the offer in a contentinfo landmark", () => {
    renderShell(false);
    const links = sourceLinks();
    expect(links).toHaveLength(1);
    expect(screen.getByRole("contentinfo").contains(links[0])).toBe(true);
  });

  // wiki-v2 #986: the shell renders the offer in both branches, so it scopes its children: a 404 inside it does not
  // add a second one.
  it.each([
    ["the default footer", null],
    [
      "a footer passed in",
      <Container component="footer" key="f">
        <SourceCodeLink />
      </Container>,
    ],
  ])("with %s, a 404 rendered inside shows the offer exactly once", (_, footer) => {
    renderShell(footer, <Error404 />);
    expect(screen.getByText("404 page not found")).toBeTruthy();
    expect(sourceLinks()).toHaveLength(1);
  });
});
