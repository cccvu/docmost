// CCC (issue #309): route-level code splitting for rarely-visited pages.
//
// Fork-owned on purpose: `App.tsx` is an upstream file (UPSTREAM_MODIFICATIONS.md #6, "modify
// minimally"), so the lazy definitions live here and App.tsx only swaps import lines and wraps <Routes>
// in the fork-owned RouteBoundary (route-boundary.tsx: loader + Reload screen). Each export is a
// React.lazy component whose chunk is fetched the first time its route renders, keeping
// settings/EE/share/auth-edge screens out of the entry bundle.
//
// Page / Home / login / Layout (and the other primary cold-load-path routes) stay EAGER on purpose:
// the page view is the primary cold-load path, and an extra round trip there would cost more than
// it saves. See lazy-pages.test.ts for the pinned set.
// The EE route pages (/pdf-render, /ai, /templates, /base and the EE /settings
// pages) are not routed in either mode (ADR 0035), so they have no lazy export here; their
// ee/ sources stay in the tree. Billing and the cloud/MFA pages stay: App.tsx gates them by constant.
// Chunk-load failures reload the document once (see lazy-with-reload.ts).
// The file also lazy-loads modal content (the non-route wrappers at the bottom), not only routes.
import {
  createElement,
  Suspense,
  type ComponentProps,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import { Loader } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { lazyWithReload } from "./lazy-with-reload";
// Type-only: erased at build time, so these do NOT put their modules on the eager graph.
import type { BaseView as BaseViewImpl } from "@/ee/base/components/base-view";
import type { SetupVerificationForm as SetupVerificationFormImpl } from "@/ee/page-verification/components/setup-verification-form";
import type { ManageVerificationForm as ManageVerificationFormImpl } from "@/ee/page-verification/components/manage-verification-form";

// ---- auth / onboarding edges ------------------------------------------------------------------
export const SetupWorkspace = lazyWithReload(() => import("@/pages/auth/setup-workspace.tsx"));
export const InviteSignup = lazyWithReload(() => import("@/pages/auth/invite-signup.tsx"));
export const MfaChallengePage = lazyWithReload(() =>
  import("@/ee/mfa/pages/mfa-challenge-page").then((m) => ({
    default: m.MfaChallengePage,
  })),
);
export const MfaSetupRequiredPage = lazyWithReload(() =>
  import("@/ee/mfa/pages/mfa-setup-required-page").then((m) => ({
    default: m.MfaSetupRequiredPage,
  })),
);
export const CreateWorkspace = lazyWithReload(() => import("@/ee/pages/create-workspace.tsx"));
export const CloudLogin = lazyWithReload(() => import("@/ee/pages/cloud-login.tsx"));
export const VerifyEmail = lazyWithReload(() => import("@/ee/pages/verify-email.tsx"));

// ---- public share -----------------------------------------------------------------------------
const loadSharedPage = () => import("@/pages/share/shared-page.tsx");
// Every ShareLayout route renders SharedPage, so the layout's factory starts the page chunk FIRST: the two
// chunks load in parallel, not layout-then-page. This call ignores a failure: SharedPage's own lazy handles it.
export const ShareLayout = lazyWithReload(() => {
  loadSharedPage().catch(() => {});
  return import("@/features/share/components/share-layout.tsx");
});
export const SharedPage = lazyWithReload(loadSharedPage);
export const ShareRedirect = lazyWithReload(() => import("@/pages/share/share-redirect.tsx"));

// ---- in-app, behind <Layout/>, but off the page-view path -------------------------------------
export const SpaceTrash = lazyWithReload(() => import("@/pages/space/space-trash.tsx"));

// ---- settings ---------------------------------------------------------------------------------
export const AccountSettings = lazyWithReload(
  () => import("@/pages/settings/account/account-settings"),
);
export const AccountPreferences = lazyWithReload(
  () => import("@/pages/settings/account/account-preferences.tsx"),
);
export const WorkspaceSettings = lazyWithReload(
  () => import("@/pages/settings/workspace/workspace-settings"),
);
export const WorkspaceMembers = lazyWithReload(
  () => import("@/pages/settings/workspace/workspace-members"),
);
export const Groups = lazyWithReload(() => import("@/pages/settings/group/groups"));
// App.tsx imported this one relatively ("./pages/settings/group/group-info"); same module.
export const GroupInfo = lazyWithReload(() => import("@/pages/settings/group/group-info"));
export const Spaces = lazyWithReload(() => import("@/pages/settings/space/spaces.tsx"));
export const Shares = lazyWithReload(() => import("@/pages/settings/shares/shares.tsx"));
export const Billing = lazyWithReload(() => import("@/ee/billing/pages/billing.tsx"));

// ---- non-route lazy wrappers ------------------------------------------------------------------
// page.tsx renders BaseView directly (outside <Routes>, so App's <Suspense> does not cover it) and the
// Bases grid (@tanstack/react-table + src/ee/base) is hidden in this deployment (seam #70). A plain
// component wrapping lazyWithReload() in its own <Suspense> keeps the call site a one-line import swap.
// Each wrapper renders its lazy component inside its own <Suspense>, so the app-level boundary never
// blanks the page while a chunk is fetched.
function withOwnSuspense<P extends object>(
  LazyComp: ComponentType<P>,
  fallback: () => ReactNode,
): (props: P) => ReactElement {
  return function WithOwnSuspense(props: P) {
    return createElement(
      Suspense,
      { fallback: fallback() },
      createElement(LazyComp as ComponentType<object>, props),
    );
  };
}

type BaseViewProps = ComponentProps<typeof BaseViewImpl>;
const LazyBaseView = lazyWithReload(() =>
  import("@/ee/base/components/base-view").then((m) => ({ default: m.BaseView })),
);
export const BaseView = withOwnSuspense<BaseViewProps>(LazyBaseView, () => null);

// The page-verification modal is mounted closed on every page, and its forms pull in @mantine/dates and
// dayjs (expiration-fields.tsx). Each form loads on first open.
function VerificationFormLoading() {
  const { t } = useTranslation();
  return createElement(
    "div",
    {
      "data-testid": "verification-form-loading",
      style: { display: "flex", justifyContent: "center", padding: "var(--mantine-spacing-md) 0" },
    },
    // role: a bare span takes no accessible name.
    createElement(Loader, { size: "sm", role: "status", "aria-label": t("Loading…") }),
  );
}
const verificationFormFallback = () => createElement(VerificationFormLoading);

type SetupVerificationFormProps = ComponentProps<typeof SetupVerificationFormImpl>;
const LazySetupVerificationForm = lazyWithReload(() =>
  import("@/ee/page-verification/components/setup-verification-form").then((m) => ({
    default: m.SetupVerificationForm,
  })),
);
export const SetupVerificationForm = withOwnSuspense<SetupVerificationFormProps>(
  LazySetupVerificationForm,
  verificationFormFallback,
);

type ManageVerificationFormProps = ComponentProps<typeof ManageVerificationFormImpl>;
const LazyManageVerificationForm = lazyWithReload(() =>
  import("@/ee/page-verification/components/manage-verification-form").then((m) => ({
    default: m.ManageVerificationForm,
  })),
);
export const ManageVerificationForm = withOwnSuspense<ManageVerificationFormProps>(
  LazyManageVerificationForm,
  verificationFormFallback,
);
