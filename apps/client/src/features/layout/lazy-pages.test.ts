import { describe, it, expect, vi } from "vitest";
import { createElement, Suspense } from "react";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { act, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import * as lazyPages from "./lazy-pages";
import { isEnterpriseLoginEnabled } from "@/features/auth-native/lib/enterprise-login";

const readSource = (relativeToThisFile: string): string =>
  readFileSync(fileURLToPath(new URL(relativeToThisFile, import.meta.url)), "utf8");

// The Bases grid (@tanstack/react-table + src/ee/base) resolves only when the test says so.
const deferredBaseView = vi.hoisted(() => {
  let resolve!: (mod: unknown) => void;
  const promise = new Promise<unknown>((r) => (resolve = r));
  return { promise, resolve };
});
vi.mock("@/ee/base/components/base-view", () => deferredBaseView.promise);

// The page-verification forms (and the @mantine/dates + dayjs they pull in) resolve only when the test says so.
const deferredSetupForm = vi.hoisted(() => {
  let resolve!: (mod: unknown) => void;
  const promise = new Promise<unknown>((r) => (resolve = r));
  return { promise, resolve };
});
vi.mock(
  "@/ee/page-verification/components/setup-verification-form",
  () => deferredSetupForm.promise,
);

const deferredManageForm = vi.hoisted(() => {
  let resolve!: (mod: unknown) => void;
  const promise = new Promise<unknown>((r) => (resolve = r));
  return { promise, resolve };
});
vi.mock(
  "@/ee/page-verification/components/manage-verification-form",
  () => deferredManageForm.promise,
);

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

// Pinned, ASCII-sorted: the exact export surface of lazy-pages.ts. This catches a route being added to
// or dropped from the lazy set. It cannot see App.tsx: a static re-import of a lazied module there
// (which would silently put the chunk back on the eager graph while the export stays) is caught by the
// App.tsx source pin further down, not by this list.
const EXPECTED_LAZY_ROUTES = [
  "AccountPreferences",
  "AccountSettings",
  "Billing",
  "CloudLogin",
  "CreateWorkspace",
  "GroupInfo",
  "Groups",
  "InviteSignup",
  "MfaChallengePage",
  "MfaSetupRequiredPage",
  "SetupWorkspace",
  "ShareLayout",
  "ShareRedirect",
  "SharedPage",
  "Shares",
  "SpaceTrash",
  "Spaces",
  "VerifyEmail",
  "WorkspaceMembers",
  "WorkspaceSettings",
];

// EE pages that are not routed in either mode (ADR 0035). Their ee/ sources
// stay, but a lazy export would be a route nobody can reach; App.tsx's 404 for them is pinned in
// app-routes.test.tsx.
const REMOVED_EE_ROUTES = [
  "AiChat",
  "AiSettings",
  "AuditLogs",
  "BasePage",
  "License",
  "PdfRenderPage",
  "Security",
  "TemplateEditor",
  "TemplateList",
  "UserApiKeys",
  "VerifiedPages",
  "WorkspaceApiKeys",
];

// Plain components that wrap a lazy() in <Suspense> for a NON-route consumer (page.tsx renders
// BaseView directly, outside <Routes>; the page-verification modal renders the two forms). Not
// react.lazy themselves — pinned separately.
const EXPECTED_LAZY_WRAPPERS = ["BaseView", "ManageVerificationForm", "SetupVerificationForm"];

const EXPECTED_EXPORTS = [...EXPECTED_LAZY_ROUTES, ...EXPECTED_LAZY_WRAPPERS].sort();

// The primary cold-load path stays eager on purpose; these must never appear here.
const MUST_STAY_EAGER = [
  "RootGate",
  "PasswordlessLogin",
  "PasswordlessVerify",
  "NativeLogin",
  "Home",
  "Page",
  "SpaceHome",
  "PageRedirect",
  "Layout",
  "SpacesPage",
  "FavoritesPage",
  "LabelPage",
  "Error404",
];

describe("lazy-pages (issue #309)", () => {
  it("pins the exact set of rarely-visited route components + lazy wrappers", () => {
    expect([...EXPECTED_LAZY_ROUTES].sort()).toEqual(EXPECTED_LAZY_ROUTES);
    expect(Object.keys(lazyPages).sort()).toEqual(EXPECTED_EXPORTS);
  });

  it("exports every route as a React.lazy component (loaded on demand)", () => {
    for (const name of EXPECTED_LAZY_ROUTES) {
      const component = (lazyPages as Record<string, unknown>)[name] as
        | { $$typeof?: symbol }
        | undefined;
      expect(component?.$$typeof, name).toBe(Symbol.for("react.lazy"));
    }
  });

  it("wiki-v2 UI cleanup: exports none of the unrouted EE pages", () => {
    for (const name of REMOVED_EE_ROUTES) {
      expect(name in lazyPages, name).toBe(false);
    }
  });

  it("never lazy-loads the primary cold-load path", () => {
    for (const name of MUST_STAY_EAGER) {
      expect(name in lazyPages, name).toBe(false);
    }
  });

  it.each(EXPECTED_LAZY_WRAPPERS)("%s is a plain Suspense wrapper (a component, not a react.lazy)", (name) => {
    const component = (lazyPages as Record<string, unknown>)[name];
    expect(typeof component).toBe("function");
    expect((component as { $$typeof?: symbol }).$$typeof).toBeUndefined();
  });

  it("BaseView suspends inside its OWN boundary: nothing until the Bases chunk resolves, then the real view", async () => {
    // An outer boundary with a visible fallback: if BaseView lacked its own <Suspense>, the pending
    // chunk would reach this one and its fallback would render.
    const { container } = render(
      createElement(
        Suspense,
        { fallback: createElement("span", { "data-testid": "outer-fallback" }) },
        createElement(lazyPages.BaseView, { pageId: "page-1", editable: false }),
      ),
    );
    expect(screen.queryByTestId("outer-fallback")).toBeNull();
    expect(container.innerHTML).toBe("");

    deferredBaseView.resolve({
      BaseView: (props: { pageId: string; editable?: boolean }) =>
        createElement(
          "div",
          { "data-testid": "real-base-view" },
          `base:${props.pageId}:${String(props.editable)}`,
        ),
    });

    const real = await screen.findByTestId("real-base-view");
    expect(real.textContent).toBe("base:page-1:false");
  });

  // jsdom has no matchMedia; MantineProvider reads it for the color scheme.
  const ensureMatchMedia = () => {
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
  };

  it("SetupVerificationForm shows its own loader until the form chunk resolves, then the real form", async () => {
    ensureMatchMedia();
    const onClose = () => {};
    render(
      createElement(
        MantineProvider,
        null,
        createElement(lazyPages.SetupVerificationForm, { pageId: "page-1", onClose }),
      ),
    );
    expect(screen.getByTestId("verification-form-loading")).toBeTruthy();
    expect(screen.getByRole("status", { name: "Loading…" })).toBeTruthy();

    deferredSetupForm.resolve({
      SetupVerificationForm: (props: { pageId: string; onClose: () => void }) =>
        createElement(
          "div",
          { "data-testid": "real-setup-form" },
          `setup:${props.pageId}:${String(props.onClose === onClose)}`,
        ),
    });

    const real = await screen.findByTestId("real-setup-form");
    expect(real.textContent).toBe("setup:page-1:true");
    expect(screen.queryByTestId("verification-form-loading")).toBeNull();
  });

  it("ManageVerificationForm shows its own loader until the form chunk resolves, then the real form", async () => {
    ensureMatchMedia();
    const onClose = () => {};
    render(
      createElement(
        MantineProvider,
        null,
        createElement(lazyPages.ManageVerificationForm, { pageId: "page-1", onClose }),
      ),
    );
    expect(screen.getByTestId("verification-form-loading")).toBeTruthy();

    deferredManageForm.resolve({
      ManageVerificationForm: (props: { pageId: string; onClose: () => void }) =>
        createElement(
          "div",
          { "data-testid": "real-manage-form" },
          `manage:${props.pageId}:${String(props.onClose === onClose)}`,
        ),
    });

    const real = await screen.findByTestId("real-manage-form");
    expect(real.textContent).toBe("manage:page-1:true");
    expect(screen.queryByTestId("verification-form-loading")).toBeNull();
  });

  it("ShareLayout requests the shared-page chunk before its own chunk resolves; both stay lazy", async () => {
    // A fresh module graph with deferred share chunks: the page chunk must be requested while the layout
    // chunk is still pending, whatever order the two mock factories run in and whatever ran before.
    vi.resetModules();
    const deferred = () => {
      let resolve!: (mod: unknown) => void;
      const promise = new Promise<unknown>((r) => (resolve = r));
      return { promise, resolve };
    };
    const page = deferred();
    const layout = deferred();
    const requested = { page: 0, layout: 0 };
    vi.doMock("@/pages/share/shared-page.tsx", () => {
      requested.page++;
      return page.promise;
    });
    vi.doMock("@/features/share/components/share-layout.tsx", () => {
      requested.layout++;
      return layout.promise;
    });
    try {
      const fresh = await import("./lazy-pages");
      expect(requested).toEqual({ page: 0, layout: 0 });

      // Render the layout alone: the page chunk must be requested without SharedPage ever rendering.
      render(createElement(Suspense, { fallback: null }, createElement(fresh.ShareLayout)));
      await vi.waitFor(() => expect(requested).toEqual({ page: 1, layout: 1 }));

      layout.resolve({ default: () => "share layout" });
      expect(await screen.findByText("share layout")).toBeTruthy();

      render(createElement(Suspense, { fallback: null }, createElement(fresh.SharedPage)));
      page.resolve({ default: () => "shared page" });
      expect(await screen.findByText("shared page")).toBeTruthy();
      await act(async () => {});
      expect(requested).toEqual({ page: 1, layout: 1 }); // one module, imported once
    } finally {
      vi.doUnmock("@/pages/share/shared-page.tsx");
      vi.doUnmock("@/features/share/components/share-layout.tsx");
    }
  });

  // ---- source-level pins ----------------------------------------------------------------------
  // Every fork-owned lazy must carry chunk-load recovery (lazy-with-reload.ts): a bare React.lazy
  // caches a post-deploy chunk rejection for the life of the document. The walk covers ALL of src, so
  // a new bare lazy() anywhere reds this test by design: route it through lazyWithReload, or (for an
  // upstream file only) add it here with its reason.
  const BARE_LAZY_ALLOWLIST: Record<string, string> = {
    "features/layout/lazy-with-reload.ts": "the wrapper itself",
    "components/ui/emoji-picker.tsx": "upstream-owned",
    "ee/api-key/components/create-api-key-modal.tsx": "upstream-owned",
    "features/editor/components/code-block/code-block-view.tsx": "upstream-owned",
    "features/editor/components/excalidraw/excalidraw-menu-lazy.tsx": "upstream-owned",
    "features/editor/components/excalidraw/excalidraw-menu.tsx": "upstream-owned",
    "features/editor/components/excalidraw/excalidraw-view-lazy.tsx": "upstream-owned",
    "features/editor/components/excalidraw/excalidraw-view.tsx": "upstream-owned",
  };
  // Fork-owned files known to use the wrapper: the walk must find each one, or it saw the wrong tree.
  const KNOWN_WRAPPER_USERS = [
    "features/analytics/posthog-analytics.tsx",
    "features/editor-ux/lazy/base-embed-view-lazy.tsx",
    "features/editor-ux/lazy/math-block-lazy.tsx",
    "features/editor-ux/lazy/math-inline-lazy.tsx",
    "features/feedback/feedback-modal-lazy.tsx",
    "features/layout/lazy-pages.ts",
  ];
  // `lazy(`, `React.lazy(`, `lazy<T>(`; never `lazyWithReload(`.
  const BARE_LAZY = /\blazy\s*(?:<[^()]*>)?\s*\(/;
  // Block comments and whole-line or trailing `//` comments (not the `//` inside a URL).
  const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

  const srcRel = "../../"; // a variable: Vite rewrites `new URL("<literal>", import.meta.url)` as an asset
  const srcRoot = fileURLToPath(new URL(srcRel, import.meta.url));
  const walk = (): { files: number; bareLazy: string[]; wrapperUsers: string[] } => {
    const out = { files: 0, bareLazy: [] as string[], wrapperUsers: [] as string[] };
    for (const entry of readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(?:[cm]?[jt]sx?)$/.test(entry.name)) continue;
      if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
      const abs = `${entry.parentPath}/${entry.name}`;
      const rel = abs.slice(srcRoot.length).split("\\").join("/");
      const code = stripComments(readFileSync(abs, "utf8"));
      out.files++;
      if (BARE_LAZY.test(code)) out.bareLazy.push(rel);
      if (code.includes("lazyWithReload(")) out.wrapperUsers.push(rel);
    }
    out.bareLazy.sort();
    return out;
  };

  it("the bare-lazy matcher sees lazy(, React.lazy( and lazy<T>(, and not lazyWithReload( or comments", () => {
    expect(BARE_LAZY.test("const X = lazy(() => import('x'));")).toBe(true);
    expect(BARE_LAZY.test("const X = React.lazy(() => import('x'));")).toBe(true);
    expect(BARE_LAZY.test("const X = lazy<typeof Y>(() => import('x'));")).toBe(true);
    expect(BARE_LAZY.test("const X = lazyWithReload(() => import('x'));")).toBe(false);
    expect(BARE_LAZY.test(stripComments("// a bare lazy() here\n/* lazy( */ ok();"))).toBe(false);
    expect(BARE_LAZY.test(stripComments('fetch("https://x/y"); lazy(f);'))).toBe(true);
  });

  it("no source file under src calls a bare lazy() outside the exact allowlist", () => {
    const { files, bareLazy, wrapperUsers } = walk();
    // Anti-vacuity: the walk saw the whole client tree, and the files known to use the wrapper.
    expect(files).toBeGreaterThan(500);
    expect(wrapperUsers).toEqual(expect.arrayContaining(KNOWN_WRAPPER_USERS));
    // Exact both ways: a new bare lazy() reds, and so does an allowlist entry that no longer needs it.
    expect(bareLazy).toEqual(Object.keys(BARE_LAZY_ALLOWLIST).sort());
  });

  it("page-verification-modal.tsx takes its forms from lazy-pages, never by a static import", () => {
    const modal = readSource("../../ee/page-verification/components/page-verification-modal.tsx");
    expect(modal).not.toMatch(
      /^\s*import\s+(?!type\b)[^;]*?\bfrom\s+["'][^"']*\/(setup|manage)-verification-form(\.tsx?)?["']/m,
    );
    expect(modal).toMatch(
      /^import\s*\{\s*SetupVerificationForm\s*\}\s*from\s*["']@\/features\/layout\/lazy-pages["'];/m,
    );
    expect(modal).toMatch(
      /^import\s*\{\s*ManageVerificationForm\s*\}\s*from\s*["']@\/features\/layout\/lazy-pages["'];/m,
    );
  });

  it("App.tsx does not statically re-import a module lazy-pages.ts lazies", () => {
    // What lazy-pages.ts defers…
    const lazied = [...readSource("./lazy-pages.ts").matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)]
      .map((m) => m[1]);
    expect(lazied.length).toBeGreaterThanOrEqual(EXPECTED_LAZY_ROUTES.length);

    // …must not be on App.tsx's static graph (type-only imports are erased and do not count).
    const app = readSource("../../App.tsx");
    const staticImports = [
      ...[...app.matchAll(/^\s*import\s+(?!type\b)[^;]*?\bfrom\s+["']([^"']+)["']/gm)].map(
        (m) => m[1],
      ),
      ...[...app.matchAll(/^\s*import\s+["']([^"']+)["']/gm)].map((m) => m[1]),
    ];
    expect(staticImports.length).toBeGreaterThan(0);

    // App.tsx lives at src/App.tsx, so "./x" there is the same module as "@/x".
    const normalize = (spec: string) =>
      spec.replace(/^\.\//, "@/").replace(/\.tsx?$/, "");
    const eager = new Set(staticImports.map(normalize));
    const collisions = lazied.map(normalize).filter((spec) => eager.has(spec));
    expect(collisions).toEqual([]);
  });

  // Matches path="...", path={"..."} and path={`...`}. A path held in a constant is caught by MFA_ELEMENT.
  const MFA_ROUTE = /path=(?:\{\s*)?(["'`])\/login\/mfa[^"'`]*\1(?:\s*\})?/g;
  // Any element of an MFA page component, whatever its path prop looks like.
  const MFA_ELEMENT = /<Mfa[A-Za-z]*\b/g;

  it("the MFA matchers see every path literal form and MFA elements, and not /login", () => {
    expect('<Route path={"/login/mfa"} />'.match(MFA_ROUTE)).toEqual(['path={"/login/mfa"}']);
    expect('<Route path="/login/mfa/setup" />'.match(MFA_ROUTE)).toEqual(['path="/login/mfa/setup"']);
    expect("<Route path={`/login/mfa`} />".match(MFA_ROUTE)).toEqual(["path={`/login/mfa`}"]);
    expect('<Route path="/login" />'.match(MFA_ROUTE)).toBeNull();
    expect("<Route path={MFA_PATH} element={<MfaChallengePage />} />".match(MFA_ELEMENT)).toEqual([
      "<MfaChallengePage",
    ]);
    expect("import { MfaChallengePage } from './x';".match(MFA_ELEMENT)).toBeNull();
  });

  // CCC #133 (ADR 0035): EE MFA login is unsupported, so the /login/mfa routes are registered only
  // inside the isEnterpriseLoginEnabled() gate (false in every mode). The lazy exports stay pinned above.
  it("App.tsx registers the /login/mfa routes only inside the isEnterpriseLoginEnabled() gate", () => {
    const app = readSource("../../App.tsx");
    expect(app).toMatch(
      /^import\s*\{\s*isEnterpriseLoginEnabled\s*\}\s*from\s*["']@\/features\/auth-native\/lib\/enterprise-login(\.ts)?["'];/m,
    );

    const gateStart = app.indexOf("{isEnterpriseLoginEnabled() && (");
    expect(gateStart, "isEnterpriseLoginEnabled() route gate").not.toBe(-1);

    // The gate's extent: from its "(" to the matching ")".
    const open = app.indexOf("(", app.indexOf("&&", gateStart));
    let depth = 0;
    let close = -1;
    for (let i = open; i < app.length; i++) {
      if (app[i] === "(") depth++;
      else if (app[i] === ")" && --depth === 0) {
        close = i;
        break;
      }
    }
    expect(close).toBeGreaterThan(open);

    const gated = app.slice(open, close);
    const outside = app.slice(0, gateStart) + app.slice(close);
    expect(gated.match(MFA_ROUTE)?.length ?? 0).toBe(2);
    expect(outside.match(MFA_ROUTE) ?? []).toEqual([]);
    expect(gated.match(MFA_ELEMENT) ?? []).toEqual(["<MfaChallengePage", "<MfaSetupRequiredPage"]);
    expect(outside.match(MFA_ELEMENT) ?? []).toEqual([]);
    // …and the gate is closed.
    expect(isEnterpriseLoginEnabled()).toBe(false);
  });
});
