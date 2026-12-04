// wiki-v2 #405: a page shows one default glyph wherever a page icon appears; a stored emoji is kept as data but never
// rendered (fork commit d33c906b). The two helpers are pinned here, plus a source scan, so an upstream bump that
// re-adds an `icon || …` render, or a fork surface that prints `page.icon`, goes red.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter } from "react-router-dom";

const EMOJI = "🚀";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock("@/features/public/queries/public-query.ts", () => ({
  usePublicContentQuery: () => ({
    data: {
      items: [
        {
          pageId: "p1",
          slugId: "abc",
          shareKey: "k1",
          title: "Launch notes",
          icon: EMOJI,
          spaceName: "Eng",
        },
      ],
    },
    isLoading: false,
    isError: false,
  }),
}));

import { getPageIcon } from "@/lib/utils";
import { PageListIcon } from "@/components/common/page-list-icon";
import { PublicContentList } from "@/features/public/components/public-content-list";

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

afterEach(cleanup);

function renderInTheme(node: React.ReactNode) {
  return render(
    <MantineProvider env="test">
      <MemoryRouter>{node}</MemoryRouter>
    </MantineProvider>,
  );
}

describe("page icons render the default glyph, never a stored emoji (#405)", () => {
  it("getPageIcon ignores the stored icon", () => {
    const { container } = renderInTheme(<>{getPageIcon(EMOJI)}</>);
    expect(container.textContent).not.toContain(EMOJI);
    expect(container.querySelectorAll("svg")).toHaveLength(1);
  });

  it("PageListIcon ignores the stored icon", () => {
    const { container } = renderInTheme(<PageListIcon icon={EMOJI} />);
    expect(container.textContent).not.toContain(EMOJI);
    expect(container.querySelectorAll("svg")).toHaveLength(1);
  });

  it("the public front-page list shows no stored emoji", () => {
    const { container, getByText } = renderInTheme(<PublicContentList />);
    expect(getByText("Launch notes")).toBeTruthy();
    expect(container.textContent).not.toContain(EMOJI);
  });
});

// A stored icon printed as a JSX child (`{page.icon}`), or used as a value with a fallback (`page?.icon || …`,
// `p.icon && …`). Attribute position (`icon={page.icon}`, passed to a helper that ignores it) is allowed.
const RENDERED_ICON = [
  /(?<![=\w])\{\s*(?:p|page|node|item)\??\.icon\s*\}/,
  /\b(?:p|page|node|item)\??\.icon\s*(?:\|\||&&)/,
];

function iconRenderHits(source: string): number[] {
  const hits: number[] = [];
  source.split("\n").forEach((line, i) => {
    if (RENDERED_ICON.some((re) => re.test(line))) hits.push(i + 1);
  });
  return hits;
}

const SRC = join(__dirname, "../..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const rel = relative(SRC, path);
    // ee/ holds upstream's enterprise templates and an unrouted base page (REMOVED_EE_ROUTES), not page icons.
    if (rel === "ee") return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("source scan: no surface renders a stored page icon (#405)", () => {
  it("the patterns catch the shapes they guard, and allow attribute position", () => {
    expect(
      iconRenderHits('<title>{`${page?.icon || ""}  ${title}`}</title>'),
    ).toEqual([1]);
    expect(iconRenderHits("{p.icon && (<Text>{p.icon}</Text>)}")).toEqual([1]);
    expect(iconRenderHits("  {node.icon}")).toEqual([1]);
    expect(
      iconRenderHits("<PageListIcon icon={page.icon} isBase={page.isBase} />"),
    ).toEqual([]);
    expect(iconRenderHits('{getPageIcon(item.icon ?? "")}')).toEqual([]);
    expect(iconRenderHits("<item.icon size={16} />")).toEqual([]);
  });

  it("the sync-block references rows use the default page glyph (IconFileDescription)", () => {
    // IconFile stays legitimate elsewhere (an attachment search hit), so this one is pinned by file.
    const source = readFileSync(
      join(
        SRC,
        "features/transclusion/components/sync-block-references-dropdown.tsx",
      ),
      "utf8",
    );
    expect(source).toMatch(/<IconFileDescription\b/);
    expect(source).not.toMatch(/<IconFile\b(?!Description)/);
  });

  it("finds no match in apps/client/src (ee/ excluded)", () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(500); // anti-vacuity: the walk really covers the client tree
    const offenders = files.flatMap((f) =>
      iconRenderHits(readFileSync(f, "utf8")).map(
        (line) => `${relative(SRC, f)}:${line}`,
      ),
    );
    expect(offenders).toEqual([]);
  });
});
