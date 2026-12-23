// Every licensed surface is HIDDEN when its feature is not entitled, never rendered disabled. One table drives each
// guarded component twice through the same providers: with the feature off it renders nothing (its marker is absent),
// and with only that feature on it renders (its marker is present), so a case can never pass just because the harness
// failed to render it. Components that cannot reach their guard with this harness alone are listed at the bottom
// with the reason and where they are covered instead.
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { MantineProvider, Menu } from "@mantine/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Provider as JotaiProvider,
  createStore,
  type PrimitiveAtom,
} from "jotai";
import { MemoryRouter } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";

// The entitlement check every guard reads, directly or through useFeatureAvailable / FeatureGate.
const { available } = vi.hoisted(() => ({ available: new Set<string>() }));
vi.mock("@/ee/hooks/use-feature", () => ({
  useHasFeature: (f: string) => available.has(f),
}));

// Shared harness mocks, the same for every case: identity translations, an admin role for the settings pages (which
// return null for non-admins before reaching their entitlement guard), no i18next HTTP backend, and the app entry's
// shared query client in place of the app entry itself (which mounts the whole app on import).
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/hooks/use-user-role", () => ({
  default: () => ({ isAdmin: true, isOwner: false, isMember: false }),
  useUserRole: () => ({ isAdmin: true, isOwner: false, isMember: false }),
}));
vi.mock("@/i18n.ts", () => ({ default: { language: "en-US" } }));
vi.mock("@/main.tsx", () => ({ queryClient: { invalidateQueries: () => {} } }));

import type { Editor } from "@tiptap/core";
import { Feature } from "@/ee/features";
import {
  pageEditorAtom,
  yjsSyncedAtom,
} from "@/features/editor/atoms/editor-atoms";
import type { ISpace } from "@/features/space/types/space.types";
import McpSettings from "@/ee/ai/components/mcp-settings";
import EnableGenerativeAi from "@/ee/ai/components/enable-generative-ai";
import EnableAiSearch, {
  AiSearchToggle,
} from "@/ee/ai/components/enable-ai-search";
import AiSettings from "@/ee/ai/pages/ai-settings";
import EnableAiChat from "@/ee/ai-chat/components/enable-ai-chat";
import RestrictApiToAdmins from "@/ee/api-key/components/restrict-api-to-admins";
import { MfaSettings } from "@/ee/mfa/components/mfa-settings";
import { PageVerificationMenuItem } from "@/ee/page-verification/components/page-verification-modal";
import PersonalSpacesSetting from "@/ee/personal-space/components/personal-spaces-setting";
import EnableScim from "@/ee/scim/components/enable-scim";
import AllowMemberTemplates from "@/ee/security/components/allow-member-templates";
import DisablePublicSharing from "@/ee/security/components/disable-public-sharing";
import EnforceMfa, {
  EnforceMfaToggle,
} from "@/ee/security/components/enforce-mfa";
import EnforceSso, {
  EnforceSsoToggle,
} from "@/ee/security/components/enforce-sso";
import SpacePublicSharingToggle from "@/ee/security/components/space-public-sharing-toggle";
import SpaceViewerCommentsToggle from "@/ee/security/components/space-viewer-comments-toggle";
import TrashRetention from "@/ee/security/components/trash-retention";
import Security from "@/ee/security/pages/security";
import SpaceSecuritySettings from "@/features/space/components/space-security-settings";
import { EmptyPageGetStarted } from "@/features/editor/components/empty-page/empty-page-get-started";

const space = {
  id: "space-1",
  name: "Space",
  slug: "space",
  settings: {},
} as unknown as ISpace;

type Store = ReturnType<typeof createStore>;

interface GuardCase {
  /** `path#Export` of the guarded component, plus the guard when one component has several. */
  site: string;
  /** The entitlement the guard checks. */
  feature: string;
  /** Entitlements on in both runs, to get past an outer guard and reach this one. */
  also?: string[];
  ui: () => React.ReactElement;
  /** Finds what the guard shows or hides. */
  marker: () => HTMLElement | null;
  /** Extra state a component needs before it can render at all (never an entitlement). */
  seed?: (store: Store, queryClient: QueryClient) => void;
}

// The security page's list reads, answered from the cache so the page makes no request.
const seedSecurityLists = (_store: Store, qc: QueryClient) => {
  qc.setQueryData(["scim-token-list", undefined], { items: [], meta: {} });
  qc.setQueryData(["sso-providers"], { items: [], meta: {} });
};

const text = (t: string) => () => screen.queryByText(t);
const switchNamed = (name: string) => () =>
  screen.queryByRole("switch", { name });

const cases: GuardCase[] = [
  {
    site: "ee/ai/components/mcp-settings#McpSettings",
    feature: Feature.MCP,
    ui: () => <McpSettings />,
    marker: text("Model Context Protocol (MCP)"),
  },
  {
    site: "ee/ai/components/enable-generative-ai#default",
    feature: Feature.AI,
    ui: () => <EnableGenerativeAi />,
    marker: text("Generative AI (Ask AI)"),
  },
  {
    site: "ee/ai/components/enable-ai-search#default",
    feature: Feature.AI,
    ui: () => <EnableAiSearch />,
    marker: text("AI-powered search (AI Answers)"),
  },
  {
    site: "ee/ai/components/enable-ai-search#AiSearchToggle",
    feature: Feature.AI,
    ui: () => <AiSearchToggle />,
    marker: switchNamed("Toggle AI search"),
  },
  {
    site: "ee/ai/pages/ai-settings#default (AI page)",
    feature: Feature.AI,
    ui: () => <AiSettings />,
    marker: text("AI settings"),
  },
  {
    site: "ee/ai/pages/ai-settings#default (MCP tab)",
    feature: Feature.MCP,
    also: [Feature.AI],
    ui: () => <AiSettings />,
    marker: () => screen.queryByRole("tab", { name: "MCP" }),
  },
  {
    site: "ee/ai-chat/components/enable-ai-chat#default",
    feature: Feature.AI,
    ui: () => <EnableAiChat />,
    marker: text("AI Chat"),
  },
  {
    site: "ee/api-key/components/restrict-api-to-admins#default",
    feature: Feature.API_KEYS,
    ui: () => <RestrictApiToAdmins />,
    marker: text("Restrict API key creation to admins"),
  },
  {
    site: "ee/mfa/components/mfa-settings#MfaSettings",
    feature: Feature.MFA,
    ui: () => <MfaSettings />,
    marker: text("2-step verification"),
    // A cached status, so the row would render with the feature off if the guard were gone (the query is disabled
    // then, but still returns cached data). Its closed modals read the current user, also from the cache.
    seed: (_store, qc) => {
      qc.setQueryData(["mfa-status"], {
        isEnabled: false,
        backupCodesCount: 0,
      });
      qc.setQueryData(["currentUser"], { user: {}, workspace: {} });
    },
  },
  {
    site: "ee/page-verification/components/page-verification-modal#PageVerificationMenuItem",
    feature: Feature.PAGE_VERIFICATION,
    ui: () => (
      <Menu opened withinPortal={false}>
        <Menu.Dropdown>
          <PageVerificationMenuItem onClick={() => {}} />
        </Menu.Dropdown>
      </Menu>
    ),
    marker: text("Add verification"),
  },
  {
    site: "ee/personal-space/components/personal-spaces-setting#default",
    feature: Feature.PERSONAL_SPACES,
    ui: () => <PersonalSpacesSetting />,
    marker: text("Allow personal spaces"),
  },
  {
    site: "ee/scim/components/enable-scim#default",
    feature: Feature.SCIM,
    ui: () => <EnableScim />,
    marker: text("Enable SCIM"),
  },
  {
    site: "ee/security/components/allow-member-templates#default",
    feature: Feature.TEMPLATES,
    ui: () => <AllowMemberTemplates />,
    marker: text("Allow members to create templates"),
  },
  {
    site: "ee/security/components/disable-public-sharing#default",
    feature: Feature.SHARING_CONTROLS,
    ui: () => <DisablePublicSharing />,
    marker: text("Prevent members from sharing pages publicly."),
  },
  {
    site: "ee/security/components/enforce-mfa#default",
    feature: Feature.MFA,
    ui: () => <EnforceMfa />,
    marker: text("Enforce two-factor authentication"),
  },
  {
    site: "ee/security/components/enforce-mfa#EnforceMfaToggle",
    feature: Feature.MFA,
    ui: () => <EnforceMfaToggle />,
    marker: switchNamed("Toggle MFA enforcement"),
  },
  {
    site: "ee/security/components/enforce-sso#default",
    feature: Feature.SSO_CUSTOM,
    ui: () => <EnforceSso />,
    marker: text("Enforce SSO"),
  },
  {
    site: "ee/security/components/enforce-sso#EnforceSsoToggle",
    feature: Feature.SSO_CUSTOM,
    ui: () => <EnforceSsoToggle />,
    marker: switchNamed("Toggle sso enforcement"),
  },
  {
    site: "ee/security/components/space-public-sharing-toggle#default",
    feature: Feature.SHARING_CONTROLS,
    ui: () => <SpacePublicSharingToggle space={space} />,
    marker: text("Prevent pages in this space from being shared publicly."),
  },
  {
    site: "ee/security/components/space-viewer-comments-toggle#default",
    feature: Feature.VIEWER_COMMENTS,
    ui: () => <SpaceViewerCommentsToggle space={space} />,
    marker: text("Allow viewers to comment"),
  },
  {
    site: "ee/security/components/trash-retention#default",
    feature: Feature.RETENTION,
    ui: () => <TrashRetention />,
    marker: text("Trash retention"),
  },
  {
    site: "ee/security/pages/security#default (whole page)",
    feature: Feature.MFA,
    ui: () => <Security />,
    marker: text("Security"),
    seed: seedSecurityLists,
  },
  {
    site: "ee/security/pages/security#default (SSO section)",
    feature: Feature.SSO_CUSTOM,
    also: [Feature.MFA],
    ui: () => <Security />,
    marker: text("Single sign-on (SSO)"),
    seed: seedSecurityLists,
  },
  {
    site: "ee/security/pages/security#default (SCIM section)",
    feature: Feature.SCIM,
    also: [Feature.MFA],
    ui: () => <Security />,
    marker: text("SCIM provisioning"),
    seed: seedSecurityLists,
  },
  // Hand-rolled guards outside ee/ that render in isolation.
  {
    site: "features/space/components/space-security-settings#default (public sharing)",
    feature: Feature.SHARING_CONTROLS,
    ui: () => <SpaceSecuritySettings space={space} />,
    marker: text("Security"),
  },
  {
    site: "features/space/components/space-security-settings#default (viewer comments)",
    feature: Feature.VIEWER_COMMENTS,
    ui: () => <SpaceSecuritySettings space={space} />,
    marker: text("Security"),
  },
  {
    site: "features/editor/components/empty-page/empty-page-get-started#EmptyPageGetStarted",
    feature: Feature.BASES,
    ui: () => <EmptyPageGetStarted pageId="page-1" editable />,
    marker: text("Get started with"),
    // An empty, synced editor: the other conditions for the chips, so only the entitlement decides.
    seed: (store) => {
      const editor = { isEmpty: true, on: () => {}, off: () => {} };
      // Without strictNullChecks the atom's `null` initial value picks jotai's read-only overload.
      store.set(
        pageEditorAtom as unknown as PrimitiveAtom<Editor | null>,
        editor as unknown as Editor,
      );
      store.set(yjsSyncedAtom, true);
    },
  },
];

function renderCase(c: GuardCase) {
  const store = createStore();
  // Seeded data never goes stale, so a seeded query is not refetched over the network.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  c.seed?.(store, queryClient);
  return render(
    <HelmetProvider>
      <MantineProvider>
        <QueryClientProvider client={queryClient}>
          <JotaiProvider store={store}>
            <MemoryRouter>
              <div data-testid="guard-host">{c.ui()}</div>
            </MemoryRouter>
          </JotaiProvider>
        </QueryClientProvider>
      </MantineProvider>
    </HelmetProvider>,
  );
}

// Mantine needs matchMedia + ResizeObserver in jsdom.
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
  if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

beforeEach(() => available.clear());
afterEach(cleanup);

describe("licensed surfaces are hidden, not disabled, when the feature is not entitled", () => {
  it.each(cases)("$site: hidden without $feature", (c) => {
    for (const f of c.also ?? []) available.add(f);
    renderCase(c);
    expect(c.marker()).toBeNull();
    // With no other entitlement on, the whole component renders nothing.
    if (!c.also && !c.site.includes("PageVerificationMenuItem")) {
      expect(screen.getByTestId("guard-host").innerHTML).toBe("");
    }
  });

  it.each(cases)("$site: shown with $feature", (c) => {
    for (const f of [...(c.also ?? []), c.feature]) available.add(f);
    renderCase(c);
    expect(c.marker()).not.toBeNull();
  });
});

// Guarded components this table does not render, and why:
// - ee/base/pages/base-page: its entitlement only feeds `editable` on the base view, it hides nothing; rendering it
//   needs the base query and the base view mocked.
// - ee/page-verification/components/page-verification-modal#PageVerificationBadge: it returns null before the guard
//   unless the page query resolves a page id, which needs the page and verification queries mocked.
// - Inner toggles that are not exported (DisablePublicSharingToggle, PersonalSpacesToggle,
//   AllowMemberTemplatesToggle, AiChatToggle) render only inside their row, whose own guard is covered above.
// - The FeatureGate groups in ee/security/pages/security, ee/api-key/pages/workspace-api-keys and
//   pages/settings/workspace/workspace-settings wrap leaves covered above; FeatureGate itself is covered in
//   feature-gate.test.tsx.
