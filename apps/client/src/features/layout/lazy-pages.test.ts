import { describe, it, expect, vi } from "vitest";
import { createElement } from "react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { render, screen } from "@testing-library/react";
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

  it("BaseView renders nothing until the Bases chunk resolves, then the real view", async () => {
    const { container } = render(
      createElement(lazyPages.BaseView, { pageId: "page-1", editable: false }),
    );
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

  // ---- source-level pins ----------------------------------------------------------------------
  // Every lazy here must carry chunk-load recovery (lazy-with-reload.ts): a bare
  // React.lazy caches a post-deploy chunk rejection for the life of the document and blanks the app.
  const LAZY_SOURCES = [
    "./lazy-pages.ts",
    "../editor-ux/lazy/base-embed-view-lazy.tsx",
    "../editor-ux/lazy/math-block-lazy.tsx",
    "../editor-ux/lazy/math-inline-lazy.tsx",
    "../analytics/posthog-analytics.tsx",
    "../feedback/feedback-modal-lazy.tsx",
  ];

  it.each(LAZY_SOURCES)("%s goes through lazyWithReload, never a bare lazy()", (file) => {
    const source = readSource(file);
    expect(source, file).toContain("lazyWithReload(");
    expect(source, `${file} calls React.lazy directly`).not.toMatch(/\blazy\(/);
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

  // Matches both JSX forms: path="..." and path={"..."}.
  const MFA_ROUTE = /path=(?:\{\s*)?["']\/login\/mfa[^"']*["'](?:\s*\})?/g;

  it("the MFA route matcher sees braced and unbraced path props, and not /login", () => {
    expect('<Route path={"/login/mfa"} />'.match(MFA_ROUTE)).toEqual(['path={"/login/mfa"}']);
    expect('<Route path="/login/mfa/setup" />'.match(MFA_ROUTE)).toEqual(['path="/login/mfa/setup"']);
    expect('<Route path="/login" />'.match(MFA_ROUTE)).toBeNull();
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
    // …and the gate is closed.
    expect(isEnterpriseLoginEnabled()).toBe(false);
  });
});
