import React from "react";
import { useAtomValue } from "jotai";
import { useHasFeature } from "@/ee/hooks/use-feature";
import { Feature } from "@/ee/features";
import { isCloud } from "@/lib/config";
import { workspaceAtom } from "@/features/user/atoms/current-user-atom";
import { isNativeAuthEnabled } from "@/features/auth-native/lib/auth-mode";

// CCC feature-availability gate.
//
// This is an internal, self-hosted deployment with no paid/enterprise entitlements,
// so Docmost's licensed features are NEVER available. Upstream renders those
// controls DISABLED with an "Available with a paid license" tooltip — noise that
// advertises things nobody can buy or use here. The rule for CCC surfaces is HIDE,
// not disable: unavailable functionality simply isn't rendered.
//
// `useFeatureAvailable` is the intention-revealing predicate (a thin wrapper over the
// upstream entitlement check) and `<FeatureGate>` is its declarative form; composite
// domain predicates like `useSpaceSecurityAvailable` live here too so a rule spanning
// several entitlements is defined once. A single inline `hasFeature`/`useHasFeature`
// check at a leaf is equivalent and fine; reach for these when the intent is "HIDE
// unavailable functionality" rather than hand-rolling `disabled={!hasFeature}` +
// upgrade tooltips, and ALWAYS for a multi-entitlement rule (calling the hooks
// unconditionally — never behind `||`/`&&` short-circuit — to keep hook order stable).

/** True iff `feature` is available in this deployment (entitled). */
export function useFeatureAvailable(feature: string): boolean {
  return useHasFeature(feature);
}

/**
 * True iff the space "Security" surface has anything to show — i.e. either paid space
 * control (public sharing or viewer comments) is available. Defined once here so the
 * parent tab-gate and the child panel agree on the rule. Both hooks are called
 * UNCONDITIONALLY (see the file header).
 */
export function useSpaceSecurityAvailable(): boolean {
  const hasSharingControls = useFeatureAvailable(Feature.SHARING_CONTROLS);
  const hasViewerComments = useFeatureAvailable(Feature.VIEWER_COMMENTS);
  return hasSharingControls || hasViewerComments;
}

/**
 * True iff the workspace "Security" settings page has any section to show — i.e. any of
 * its paid controls (MFA / public-sharing / trash-retention / custom SSO / SCIM), or
 * SSO's cloud affordance, is available. Defined once here (same doctrine as
 * `useSpaceSecurityAvailable`) so the page can hide itself entirely — like `ai-settings`
 * — instead of rendering a lone title when every child section self-hides. All hooks are
 * called UNCONDITIONALLY to keep hook order stable.
 */
export function useSecuritySettingsAvailable(): boolean {
  const hasMfa = useFeatureAvailable(Feature.MFA);
  const hasSharingControls = useFeatureAvailable(Feature.SHARING_CONTROLS);
  const hasRetention = useFeatureAvailable(Feature.RETENTION);
  const hasCustomSso = useFeatureAvailable(Feature.SSO_CUSTOM);
  const hasScim = useFeatureAvailable(Feature.SCIM);
  return (
    hasMfa ||
    hasSharingControls ||
    hasRetention ||
    hasCustomSso ||
    isCloud() ||
    hasScim
  );
}

/**
 * True iff the AI chat (the `/ai` page and the chat aside) can be used: the AI entitlement AND the
 * workspace's `ai.chat` setting (wiki-v2 #858). The setting alone is not enough: the server stores it with
 * no licence check, while the `/ai` route is registered only for an entitled build, so a link gated on the
 * setting alone lands on a 404 or an empty EE aside. Both hooks are called UNCONDITIONALLY.
 */
export function useAiChatAvailable(): boolean {
  const hasAi = useFeatureAvailable(Feature.AI);
  const workspace = useAtomValue(workspaceAtom);
  return hasAi && workspace?.settings?.ai?.chat === true;
}

/**
 * True iff a comment thread can be resolved or re-opened from the SPA. Always true (wiki-v2 #858): the fork
 * serves `POST /api/comments/resolve` itself in both auth modes (`apps/server/src/authz/comment-resolution/`,
 * mounted unconditionally), decided by the same `validateCanComment` rule as posting a comment. Upstream
 * gates the UI on the `comment:resolution` licence entitlement, which this build never grants, so gating on it
 * would leave a thread resolved through the API under "Resolved" with no way to resolve or re-open one in the SPA.
 */
export function useCommentResolutionAvailable(): boolean {
  return true;
}

/**
 * True iff Share → Access (page restriction and per-person grants) can be used (wiki-v2 #1172): remote mode only.
 * The fork serves the tab's reads and writes itself (`apps/server/src/authz/page-restriction/`); in native mode
 * the reads are not mounted. Upstream gates the tab on the `page:permissions` licence entitlement, which this build
 * never grants. The caller also requires space Manage Settings, the server's own gate for these routes.
 */
export function usePageRestrictionsAvailable(): boolean {
  return !isNativeAuthEnabled();
}

/**
 * Render `children` only when `feature` is available; otherwise render `fallback`
 * (default: nothing). Use this to HIDE unavailable/paid functionality rather than
 * showing a disabled "upgrade" affordance.
 */
export function FeatureGate({
  feature,
  children,
  fallback = null,
}: {
  feature: string;
  children: React.ReactNode;
  fallback?: React.ReactNode;
}): React.ReactElement | null {
  const available = useFeatureAvailable(feature);
  return <>{available ? children : fallback}</>;
}
