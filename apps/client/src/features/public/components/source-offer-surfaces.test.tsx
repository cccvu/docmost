import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router-dom";
import type { ReactElement } from "react";

// wiki-v2 #973: the AGPL §13 source offer on the two upstream-owned page frames that render outside every shell:
// Error404 (seam §18: an unknown path, a bad share or page link, the signed-in 404) and AuthLayout (seam §16: the
// native invite and first-run setup pages). Rendered through the real components. NOT upstream Docmost code.

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock("react-helmet-async", () => ({ Helmet: () => null }));
vi.mock("@/features/brand/brand-logo", () => ({ Brand: () => null }));
vi.mock("@/lib/config.ts", () => ({ getAppName: () => "Wiki" }));

import { Error404 } from "@/components/ui/error-404";
import { AuthLayout } from "@/features/auth/components/auth-layout";
import { SourceOfferScope } from "./source-code-link";
import { SOURCE_CODE_URL } from "../source-offer";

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

afterEach(cleanup);

function renderPage(page: ReactElement) {
  return render(
    <MantineProvider env="test">
      <MemoryRouter>{page}</MemoryRouter>
    </MantineProvider>,
  );
}

const sourceLinks = () => screen.queryAllByRole("link", { name: /^Source code/ });

function expectOneOfferInContentinfo() {
  const links = sourceLinks();
  expect(links).toHaveLength(1);
  expect(links[0].getAttribute("href")).toBe(SOURCE_CODE_URL);
  expect(links[0].getAttribute("target")).toBe("_blank");
  expect(links[0].getAttribute("rel")).toBe("noopener noreferrer");
  expect(screen.getByRole("contentinfo").contains(links[0])).toBe(true);
}

describe("Error404 (seam §18)", () => {
  it("bare: carries one source offer, in a contentinfo footer", () => {
    renderPage(<Error404 />);
    expect(screen.getByText("404 page not found")).toBeTruthy();
    expectOneOfferInContentinfo();
  });

  it("inside a shell that already offers it: renders none of its own", () => {
    renderPage(
      <SourceOfferScope>
        <Error404 />
      </SourceOfferScope>,
    );
    expect(screen.getByText("404 page not found")).toBeTruthy();
    expect(sourceLinks()).toHaveLength(0);
  });
});

describe("AuthLayout (seam §16)", () => {
  it("carries one source offer in a contentinfo landmark outside <main>", () => {
    renderPage(
      <AuthLayout>
        <p>form</p>
      </AuthLayout>,
    );
    expectOneOfferInContentinfo();
    const main = document.querySelector("main");
    expect(main?.textContent).toBe("form");
    expect(main?.contains(screen.getByRole("contentinfo"))).toBe(false);
  });

  // wiki-v2 #986: the layout renders the offer, so it scopes its children: a 404 inside it does not add a second one.
  it("a 404 rendered inside it shows the offer exactly once", () => {
    renderPage(
      <AuthLayout>
        <Error404 />
      </AuthLayout>,
    );
    expect(screen.getByText("404 page not found")).toBeTruthy();
    expectOneOfferInContentinfo();
  });
});
