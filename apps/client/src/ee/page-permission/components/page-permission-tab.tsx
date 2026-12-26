import { useId, useRef, useState } from "react";
import {
  Box,
  Button,
  Divider,
  Group,
  Paper,
  Select,
  Stack,
  Text,
  ThemeIcon,
} from "@mantine/core";
import { useTranslation } from "react-i18next";
import { IconShieldLock } from "@tabler/icons-react";
import { usePageQuery } from "@/features/page/queries/page-query";
import { MultiMemberSelect } from "@/features/space/components/multi-member-select";
import {
  IPageRestrictionInfo,
  PagePermissionRole,
} from "@/ee/page-permission/types/page-permission.types";
import {
  useAddPagePermissionMutation,
  useRestrictPageMutation,
  useUnrestrictPageMutation,
} from "@/ee/page-permission/queries/page-permission-query";
import { pagePermissionRoleData } from "@/ee/page-permission/types/page-permission-role-data";
import { GeneralAccessSelect } from "@/ee/page-permission";
import { PagePermissionList } from "@/ee/page-permission";
import classes from "./page-permission.module.css";
// CCC #1172: which access changes the server would refuse, and the confirm before opening a page.
import {
  blockerReason,
  confirmUnrestrict,
  restrictBlocker,
  unrestrictBlocker,
} from "@/features/page-restriction/page-restriction-ux";

type PagePermissionTabProps = {
  pageId: string;
  restrictionInfo: IPageRestrictionInfo;
};

export function PagePermissionTab({
  pageId,
  restrictionInfo,
}: PagePermissionTabProps) {
  const { t } = useTranslation();
  const { data: page } = usePageQuery({ pageId }); // CCC (wiki-v2 #1175): cached by the modal; scopes the picker
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [role, setRole] = useState<string>(PagePermissionRole.WRITER);

  const restrictMutation = useRestrictPageMutation();
  const unrestrictMutation = useUnrestrictPageMutation();
  const addPermissionMutation = useAddPagePermissionMutation();
  const accessRef = useRef<HTMLButtonElement>(null); // CCC #1172: where focus goes after an unrestrict

  const hasInheritedRestriction = restrictionInfo.hasInheritedRestriction;
  const hasDirectRestriction = restrictionInfo.hasDirectRestriction;
  const canManage = restrictionInfo.userAccess.canManage;
  const restrictReason = blockerReason(restrictBlocker(restrictionInfo), t);
  const unrestrictReason = blockerReason(unrestrictBlocker(restrictionInfo), t);
  // CCC: one access change at a time; a second pick while one is in flight sends nothing.
  const busy = restrictMutation.isPending || unrestrictMutation.isPending;
  // CCC: the reason the other setting is unavailable also describes the controls it blocks.
  const reason = hasDirectRestriction ? unrestrictReason : restrictReason;
  const reasonId = useId();
  const describedBy = reason ? reasonId : undefined;

  // CCC #1172: every mutation reports its own outcome (toast + re-read), so a rejection is caught here silently.
  const unrestrict = async () => {
    if (busy || unrestrictReason || !(await confirmUnrestrict(t))) return;
    try {
      await unrestrictMutation.mutateAsync(pageId);
    } catch {
      /* reported by the mutation */
    }
    // CCC #1172: "Remove all" leaves with the access list, so focus goes to the access select, never to <body>.
    accessRef.current?.focus();
  };

  const handleDirectAccessChange = async (value: "open" | "restricted") => {
    if (busy) return;
    if (value === "restricted" && !hasDirectRestriction) {
      if (restrictReason) return;
      try {
        await restrictMutation.mutateAsync(pageId);
      } catch {
        /* reported by the mutation */
      }
    } else if (value === "open" && hasDirectRestriction) {
      await unrestrict();
    }
  };

  const handleAddMembers = async () => {
    if (memberIds.length === 0) return;

    const userIds = memberIds
      .filter((id) => id.startsWith("user-"))
      .map((id) => id.replace("user-", ""));

    const groupIds = memberIds
      .filter((id) => id.startsWith("group-"))
      .map((id) => id.replace("group-", ""));

    try {
      await addPermissionMutation.mutateAsync({
        pageId,
        role: role as PagePermissionRole,
        ...(userIds.length > 0 && { userIds }),
        ...(groupIds.length > 0 && { groupIds }),
      });
      setMemberIds([]);
    } catch {
      /* CCC #1172: reported by the mutation; the selection is kept for a retry */
    }
  };

  const handleRemoveAll = unrestrict;

  return (
    <Stack gap="md">
      {/* CCC #1172: no ancestor is named (the read carries none); a page's own list replaces its parent's. */}
      {hasInheritedRestriction && (
        <Paper className={classes.inheritedSection} p="sm" radius="sm">
          <Group gap="sm" wrap="nowrap">
            <ThemeIcon
              size="lg"
              radius="sm"
              variant="light"
              color="orange"
            >
              <IconShieldLock size={18} stroke={1.5} />
            </ThemeIcon>
            <Box style={{ flex: 1 }}>
              <Text size="sm" fw={500}>
                {t("A parent page is restricted")}
              </Text>
              {/* CCC: only a page with its own list shows one. */}
              {hasDirectRestriction && (
                <Text size="xs" c="dimmed">
                  {t(
                    "A page's own access list replaces its parent's, so only the people listed on this page can open it.",
                  )}
                </Text>
              )}
            </Box>
          </Group>
        </Paper>
      )}

      <Box>
        <GeneralAccessSelect
          targetRef={accessRef}
          value={hasDirectRestriction ? "restricted" : "open"}
          onChange={handleDirectAccessChange}
          disabled={!canManage}
          busy={busy}
          describedBy={describedBy}
          hasInheritedRestriction={hasInheritedRestriction}
          openDisabledReason={unrestrictReason}
          restrictDisabledReason={restrictReason}
        />
        {/* CCC #1172: the reason the other setting is unavailable, outside the menu so it is always read. */}
        {reason ? (
          <Text id={reasonId} size="xs" c="dimmed" mt={4} data-testid="access-blocked-reason">
            {reason}
          </Text>
        ) : (
          !hasDirectRestriction && (
            <Text size="xs" c="dimmed" mt={4}>
              {t("Restrict this page to choose who can open it")}
            </Text>
          )
        )}
      </Box>

      {hasDirectRestriction && (
        <>
          <Divider />

          {canManage && (
            <Group gap="xs" align="flex-end">
              <Box style={{ flex: 1 }}>
                {/* CCC (wiki-v2 #797, INV-6): restricted pages take per-person grants only. */}
                <MultiMemberSelect
                  value={memberIds}
                  onChange={setMemberIds}
                  includeGroups={false}
                  spaceId={page?.spaceId}
                  description={t("Grantees must also be members of this space.")}
                />
              </Box>
              <Select
                aria-label={t("Role")}
                data={pagePermissionRoleData.map((r) => ({
                  label: t(r.label),
                  value: r.value,
                }))}
                value={role}
                onChange={(value) => value && setRole(value)}
                allowDeselect={false}
                variant="filled"
                w={120}
              />
              <Button
                onClick={handleAddMembers}
                disabled={memberIds.length === 0 || busy} // CCC: no grant while a restrict/unrestrict is in flight
                loading={addPermissionMutation.isPending}
              >
                {t("Add")}
              </Button>
            </Group>
          )}

          <PagePermissionList
            pageId={pageId}
            canManage={canManage}
            onRemoveAll={handleRemoveAll}
            removeAllDisabled={!!unrestrictReason}
            removeAllLoading={unrestrictMutation.isPending}
            removeAllDescribedBy={describedBy}
            busy={busy} // CCC
          />
        </>
      )}
    </Stack>
  );
}
