import { Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import type { TFunction } from "i18next";

/**
 * CCC fork addition (cccvu/wiki-v2#867) — use-auth.ts (seam §28): the sign-out question. Resolves true for "Sign out
 * anyway", false for "Stay signed in". `unsaved` is the count of this user's unsaved copies, or null when this browser
 * could not check them. Only the two buttons answer it: Escape, a click outside and a close button are off, so the
 * user is never left believing they signed out when the dialog only closed.
 */
export function confirmCollabSignOut(
  unsaved: number | null,
  t: TFunction | ((key: string, options?: Record<string, unknown>) => string),
): Promise<boolean> {
  const tr = t as (key: string, options?: Record<string, unknown>) => string;
  // Mantine calls onClose after onConfirm as well: the first answer wins (a promise settles once).
  return new Promise((settle) => {
    modals.openConfirmModal({
      title:
        unsaved === null ? tr("Sign out?") : tr("Sign out with unsaved changes?"),
      children: (
        <Text size="sm">
          {unsaved === null
            ? tr(
                "This browser could not check for unsaved changes. If a page has changes that are not saved to the server yet, signing out deletes them from this browser.",
              )
            : tr("{{count}} pages have unsaved changes in this browser", { count: unsaved })}
        </Text>
      ),
      centered: true,
      closeOnEscape: false,
      closeOnClickOutside: false,
      withCloseButton: false,
      labels: { confirm: tr("Sign out anyway"), cancel: tr("Stay signed in") },
      confirmProps: { color: "red" },
      onConfirm: () => settle(true),
      onCancel: () => settle(false),
      onClose: () => settle(false),
    });
  });
}
