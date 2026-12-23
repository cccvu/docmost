import { describe, it, expect, beforeAll, beforeEach, vi, type Mock } from "vitest";
import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router-dom";
import { PublicContentList } from "./public-content-list";
import { usePublicContentQuery } from "@/features/public/queries/public-query";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock("@/features/public/queries/public-query", () => ({
  usePublicContentQuery: vi.fn(),
}));

const mockQuery = usePublicContentQuery as unknown as Mock;

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
});

beforeEach(() => mockQuery.mockReset());

function renderList() {
  return render(
    <MantineProvider>
      <MemoryRouter>
        <PublicContentList />
      </MemoryRouter>
    </MantineProvider>,
  );
}

const item = {
  pageId: "p1",
  slugId: "handbook-1",
  title: "Public Handbook",
  icon: null,
  spaceName: "Docs",
  shareKey: "abc123",
  createdAt: "2026-01-01",
  updatedAt: "2026-02-01",
};

describe("PublicContentList", () => {
  it("shows the section (no card links) while loading", () => {
    mockQuery.mockReturnValue({ isLoading: true, isError: false, data: undefined });
    renderList();
    expect(screen.getByText("Explore public pages")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("renders each public page as a link into its /share page", () => {
    mockQuery.mockReturnValue({ isLoading: false, isError: false, data: { items: [item], meta: {} } });
    renderList();
    const link = screen.getByRole("link", { name: /Public Handbook/i });
    expect(link.getAttribute("href")).toBe("/share/abc123/p/handbook-1");
  });

  it("shows an empty state when nothing is published", () => {
    mockQuery.mockReturnValue({ isLoading: false, isError: false, data: { items: [], meta: {} } });
    renderList();
    expect(
      screen.getByText(/No public pages have been published yet/i),
    ).toBeTruthy();
  });

  it("keeps the section + #browse target mounted on error so the hero CTA still resolves (#29)", () => {
    mockQuery.mockReturnValue({ isLoading: false, isError: true, data: undefined });
    const { container } = renderList();
    // heading + the #browse anchor the hero links to both persist (no dead-click)
    expect(screen.getByText("Explore public pages")).toBeTruthy();
    expect(container.querySelector("#browse")).not.toBeNull();
    // inner body degrades to a short message; no card links render
    expect(
      screen.getByText(/We couldn't load public pages right now/i),
    ).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("makes the #browse target programmatically focusable, so the hero's in-page link moves focus there", () => {
    mockQuery.mockReturnValue({ isLoading: false, isError: false, data: { items: [item], meta: {} } });
    const { container } = renderList();
    const target = container.querySelector("#browse") as HTMLElement;
    expect(target.getAttribute("tabindex")).toBe("-1");
    target.focus();
    expect(document.activeElement).toBe(target);
  });

  it("clears the fixed shell header when the in-page link scrolls to #browse", () => {
    mockQuery.mockReturnValue({ isLoading: false, isError: false, data: { items: [item], meta: {} } });
    const { container } = renderList();
    const target = container.querySelector("#browse") as HTMLElement;
    expect(target.style.scrollMarginTop).toBe("var(--app-shell-header-offset, 0px)");
  });
});
