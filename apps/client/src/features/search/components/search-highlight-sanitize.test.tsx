// wiki-v2 #1028: search result highlights are rendered as HTML. Every call site sanitizes them with the real
// DOMPurify, an allowlist of mark, em, strong and b, and ALLOWED_ATTR: []. This renders the three real call
// sites (page result, attachment result, shared-page search) with the real DOMPurify, so a DOMPurify bump or
// a widened allowlist that changes what reaches the DOM fails here.
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router-dom";
import React from "react";

// The Spotlight shell needs a live store; only what it renders inside matters here.
vi.mock("@mantine/spotlight", () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => (
    <>{children}</>
  );
  return {
    Spotlight: {
      Root: Pass,
      ActionsList: Pass,
      Empty: Pass,
      Search: () => null,
      Action: ({ children }: { children?: React.ReactNode }) => (
        <div data-testid="spotlight-action">{children}</div>
      ),
    },
  };
});
vi.mock("@/features/search/constants.ts", () => ({
  shareSearchSpotlightStore: {},
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

const shareResults = vi.hoisted(() => ({ data: [] as unknown[] }));
vi.mock("@/features/search/queries/search-query", () => ({
  useShareSearchQuery: () => ({ data: shareResults.data }),
}));

import { SearchResultItem } from "./search-result-item";
import { ShareSearchSpotlight } from "./share-search-spotlight";

// Allowed tags, then markup outside the allowlist: a script, an image with an event handler, a javascript:
// link, a style block, an iframe, foreign content, and attributes on allowed tags.
const HIGHLIGHT =
  '<mark>a</mark><em>b</em><strong>s</strong>' +
  "<script>window.__ran = 1</script>" +
  '<img src="x" onerror="window.__ran = 1">' +
  '<a href="javascript:window.__ran=1">c</a>' +
  "<style>p { color: red }</style>" +
  '<iframe src="https://example.com"></iframe>' +
  "<svg><mark>f</mark></svg>" +
  '<b class="x" style="color:red" onclick="window.__ran = 1">d</b>' +
  '<mark title="t" id="i" aria-label="l" data-x="1">e</mark>';

// What the allowlist leaves: the allowed tags and the text of removed elements (never a script's or a style's
// text, nothing from inside the svg). ALLOWED_ATTR: [] removes every attribute except data-* and aria-*:
// DOMPurify keeps those unless ALLOW_DATA_ATTR / ALLOW_ARIA_ATTR is false, and the call sites do not set
// either. Nothing in the search UI reads them; if a call site starts refusing them, update this pin.
const EXPECTED =
  "<mark>a</mark><em>b</em><strong>s</strong>c" +
  '<b>d</b><mark aria-label="l" data-x="1">e</mark>';

const ALLOWED = new Set(["MARK", "EM", "STRONG", "B"]);

const space = { id: "s1", name: "Space", slug: "space" };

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

afterEach(() => {
  cleanup();
  shareResults.data = [];
});

function renderInShell(node: React.ReactNode) {
  return render(
    <MantineProvider env="test">
      <MemoryRouter>{node}</MemoryRouter>
    </MantineProvider>,
  );
}

// The highlight's container is the parent of its first <mark>.
function highlightOf(container: HTMLElement): HTMLElement {
  const mark = container.querySelector("mark");
  expect(mark).not.toBeNull();
  return mark!.parentElement as HTMLElement;
}

function expectOnlyAllowlistedMarkup(el: HTMLElement) {
  expect(el.innerHTML).toBe(EXPECTED);
  const nodes = Array.from(el.querySelectorAll("*"));
  expect(nodes.length).toBeGreaterThan(0);
  for (const n of nodes) {
    expect(ALLOWED.has(n.tagName)).toBe(true);
    for (const attr of Array.from(n.attributes)) {
      expect(attr.name).toMatch(/^(data|aria)-/);
    }
  }
  expect(el.querySelector("script, img, a, style, iframe, svg")).toBeNull();
  // Cannot fail under jsdom (it runs no script inserted as HTML, loads no image, follows no link): the exact
  // innerHTML pin above is the check (wiki-v2 #1092). Kept for a test environment that does execute them.
  expect((window as { __ran?: number }).__ran).toBeUndefined();
}

describe("search highlight sanitizing (real DOMPurify)", () => {
  it("a page result keeps only mark, em, strong and b", () => {
    const { container } = renderInShell(
      <SearchResultItem
        isAttachmentResult={false}
        result={
          {
            id: "p1",
            slugId: "abc",
            title: "Page",
            icon: null,
            highlight: HIGHLIGHT,
            space,
          } as never
        }
      />,
    );
    expectOnlyAllowlistedMarkup(highlightOf(container));
  });

  it("an attachment result keeps only mark, em, strong and b", () => {
    const { container } = renderInShell(
      <SearchResultItem
        isAttachmentResult
        result={
          {
            id: "f1",
            fileName: "file.pdf",
            highlight: HIGHLIGHT,
            space,
            page: { id: "p1", slugId: "abc", title: "Page" },
          } as never
        }
      />,
    );
    expectOnlyAllowlistedMarkup(highlightOf(container));
  });

  it("a shared-page search result keeps only mark, em, strong and b", () => {
    shareResults.data = [
      {
        id: "p1",
        slugId: "abc",
        title: "Page",
        icon: null,
        highlight: HIGHLIGHT,
      },
    ];
    const { container } = renderInShell(<ShareSearchSpotlight shareId="sh1" />);
    expectOnlyAllowlistedMarkup(highlightOf(container));
  });
});
