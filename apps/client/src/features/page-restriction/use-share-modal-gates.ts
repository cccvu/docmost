import { useEffect, useState } from "react";
import { useModals } from "@mantine/modals";
import { usePageRestrictionsAvailable } from "@/features/feature-availability/feature-gate";
import { useSpaceAbility } from "@/features/space/permissions/use-space-ability";
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from "@/features/space/permissions/permissions.type";

// NOT upstream Docmost code: the Share dialog's two gates, kept here so the upstream dialog holds one call each.

/**
 * Whether Esc may close the dialog. Esc on a confirmation opened from it closes only that confirmation: in a browser
 * the confirmation's own Esc listener runs first and React re-renders before the dialog's runs, so this stays false
 * until the next task, not just while a confirmation is open.
 */
export function useShareModalCloseOnEscape(): boolean {
  const confirmOpen = useModals().modals.length > 0;
  const [escapeHeld, setEscapeHeld] = useState(false);
  if (confirmOpen && !escapeHeld) setEscapeHeld(true);
  useEffect(() => {
    if (confirmOpen || !escapeHeld) return;
    const timer = setTimeout(() => setEscapeHeld(false), 0);
    return () => clearTimeout(timer);
  }, [confirmOpen, escapeHeld]);
  return !confirmOpen && !escapeHeld;
}

/**
 * The Access tab shows only where page restriction is served (remote mode) and the user administers the space (the
 * server's gate for these routes). Recomputed every render, so it appears once the space query lands; the active tab
 * is derived from the user's pick, so a tab that disappears falls back to "publish".
 */
export function useShareModalTabs(spacePermissions: unknown) {
  const restrictionsAvailable = usePageRestrictionsAvailable();
  const spaceAbility = useSpaceAbility(spacePermissions);
  const hasPagePermissions =
    restrictionsAvailable && spaceAbility.can(SpaceCaslAction.Manage, SpaceCaslSubject.Settings);
  const [selectedTab, setActiveTab] = useState<string | null>("publish");
  const activeTab = selectedTab === "access" && !hasPagePermissions ? "publish" : selectedTab;
  return { hasPagePermissions, activeTab, setActiveTab };
}
