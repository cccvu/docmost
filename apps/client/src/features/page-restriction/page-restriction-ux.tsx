import { Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { isAxiosError } from "axios";
import {
  errorStatus,
  refusalMessage,
  type Translate,
} from "@/features/request-errors/request-error";
import { STEP_UP_REQUIRED_CODE } from "@/features/request-errors/step-up";

// wiki-v2 #1172 — NOT upstream Docmost code. The Share → Access tab's decisions, kept in one fork-owned module so
// the seams in `ee/page-permission/` stay one-line calls. The server is the boundary: every rule here only mirrors
// a refusal the server makes anyway, so the UI can say why before the user tries.

/** The permission-info read the tab renders (the server's `POST /pages/permission-info`). */
export type RestrictionInfoView = {
  hasDirectRestriction: boolean;
  /** True when an ancestor is restricted, or when the server could not finish the ancestor walk. */
  hasInheritedRestriction: boolean;
  /** True while a direct sub-page (trashed ones count) has no restriction of its own. */
  hasUnrestrictedSubpages: boolean;
  userAccess: { canView: boolean; canEdit: boolean; canManage: boolean };
};

/**
 * `subpages`: restrict, an unrestricted direct sub-page would be hidden (server `hides_subpages`).
 * `exposed_subpages`: unrestrict, an unrestricted direct sub-page is visible to nobody now and would open to the
 * whole space (server `exposes_subpages`); no dialog can reach it, so the reason names no in-app fix.
 */
export type RestrictionBlocker =
  | "subpages"
  | "exposed_subpages"
  | "parent_restricted"
  | "cannot_edit"
  | null;

/**
 * Why restricting this page would be refused, or null. Restricting a page whose sub-pages have no restriction of
 * their own would leave them visible to nobody (server `409 hides_subpages`). An already-restricted page has
 * nothing to block (the server answers a repeat as a no-op).
 */
export function restrictBlocker(info: RestrictionInfoView): RestrictionBlocker {
  if (info.hasDirectRestriction) return null;
  if (info.hasUnrestrictedSubpages) return "subpages";
  return null;
}

/**
 * Why removing this page's restriction would be refused, or null. The order follows the server's: edit access
 * first (`403 actor_cannot_edit`), then a restricted ancestor (`409 hides_page`: the page would be visible to
 * nobody), then unrestricted sub-pages (`409 exposes_subpages`). An unrestricted page has nothing to block.
 */
export function unrestrictBlocker(info: RestrictionInfoView): RestrictionBlocker {
  if (!info.hasDirectRestriction) return null;
  if (!info.userAccess.canEdit) return "cannot_edit";
  if (info.hasInheritedRestriction) return "parent_restricted";
  if (info.hasUnrestrictedSubpages) return "exposed_subpages";
  return null;
}

/** The sentence shown beside a disabled access option. */
export function blockerReason(blocker: RestrictionBlocker, t: Translate): string | null {
  switch (blocker) {
    // Trashed sub-pages count on the server too, and the trash offers no Share dialog.
    case "subpages":
      return t(
        "Some sub-pages, including any in the trash, have no access list of their own. Restrict them first; restore a trashed one to restrict it, or delete it permanently. Restoring makes it, and the sub-pages trashed with it, readable to everyone in the space until each is restricted.",
      );
    case "exposed_subpages":
      return t(
        "Some sub-pages, including any in the trash, have no access list of their own, so no one can open them, and opening this page would show them to everyone in the space. An administrator must restrict them through the API first.",
      );
    case "parent_restricted":
      return t("A parent page is restricted, so this page must keep its own access list.");
    case "cannot_edit":
      return t("You need edit access to this page to open it to everyone.");
    default:
      return null;
  }
}

export type AclWriteOutcome =
  | { ok: true; propagation?: string | null }
  | { ok: false; error: unknown };

export type AclWriteNotice = {
  /** refused: nothing changed. unknown: the write may or may not have landed. pending: saved, not yet enforced. */
  kind: "refused" | "unknown" | "pending";
  message: string;
};

function bodyCode(error: unknown): string | undefined {
  if (!isAxiosError(error)) return undefined;
  const data: unknown = error.response?.data;
  const code =
    data && typeof data === "object" ? (data as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

/**
 * What to tell the user after an access write, or null for nothing (I89). Only a 4xx refusal or a coded 503 proves
 * nothing changed. A dropped connection, a timeout, a 504 or any other 5xx leaves the outcome unknown, so the
 * caller re-reads the server's state. A step-up refusal says nothing: the api client is already sending the browser
 * to re-confirm the sign-in.
 */
export function aclWriteOutcomeMessage(
  outcome: AclWriteOutcome,
  t: Translate,
  fallback: string,
): AclWriteNotice | null {
  // `in`, not `outcome.ok`: the client builds without strictNullChecks, which disables union narrowing on `ok`.
  if (!("error" in outcome)) {
    return outcome.propagation === "pending"
      ? { kind: "pending", message: t("Saved; it may take a moment to take effect everywhere") }
      : null;
  }
  const { error } = outcome;
  const status = errorStatus(error);
  if (status === 403 && bodyCode(error) === STEP_UP_REQUIRED_CODE) return null;
  const refused =
    status !== null &&
    ((status >= 400 && status < 500) || (status === 503 && bodyCode(error) !== undefined));
  if (refused) return { kind: "refused", message: refusalMessage(error, t, fallback) };
  return {
    kind: "unknown",
    message: t("Couldn't confirm whether this was saved — showing the current settings"),
  };
}

const NOTICE_COLOR: Record<AclWriteNotice["kind"], string> = {
  refused: "red",
  unknown: "yellow",
  pending: "blue",
};

export function showAclWriteNotice(notice: AclWriteNotice | null): void {
  if (!notice) return;
  notifications.show({ message: notice.message, color: NOTICE_COLOR[notice.kind] });
}

/** Ask before any unrestrict: it opens the page to the whole space and drops its access list. */
export function confirmUnrestrict(t: Translate): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const answer = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    modals.openConfirmModal({
      title: t("Open this page to everyone in the space?"),
      children: (
        <Text size="sm">
          {t("Everyone in this space will be able to open it; its access list is cleared.")}
        </Text>
      ),
      centered: true,
      labels: { confirm: t("Open to everyone"), cancel: t("Cancel") },
      confirmProps: { color: "red" },
      // The close X is named, and focus starts on the safe answer rather than on the X.
      closeButtonProps: { "aria-label": t("Close") },
      cancelProps: { "data-autofocus": true },
      onConfirm: () => answer(true),
      onCancel: () => answer(false),
      onClose: () => answer(false),
    });
  });
}
