import { Button, Center, Group, Loader, ScrollArea, Text } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { useAtomValue } from "jotai";
import { useEffect, useRef } from "react";
import { modals } from "@mantine/modals";
import { userAtom } from "@/features/user/atoms/current-user-atom";
import { PagePermissionRole } from "@/ee/page-permission/types/page-permission.types";
import {
  usePagePermissionsQuery,
  useRemovePagePermissionMutation,
  useUpdatePagePermissionRoleMutation,
} from "@/ee/page-permission/queries/page-permission-query";
import { PagePermissionItem } from "@/ee/page-permission";
import classes from "./page-permission.module.css"; // CCC #1172
import { usePagePeopleEmails } from "@/features/page-restriction/use-page-people-emails";

type PagePermissionListProps = {
  pageId: string;
  canManage: boolean;
  onRemoveAll?: () => void;
  removeAllDisabled?: boolean; // CCC #1172: the unrestrict would be refused
  removeAllLoading?: boolean; // CCC: the unrestrict is in flight
  removeAllDescribedBy?: string; // CCC: the id of the reason it is disabled
  busy?: boolean; // CCC: an access change is in flight in the tab
};

export function PagePermissionList({
  pageId,
  canManage,
  onRemoveAll,
  removeAllDisabled,
  removeAllLoading,
  removeAllDescribedBy,
  busy,
}: PagePermissionListProps) {
  const { t } = useTranslation();
  const currentUser = useAtomValue(userAtom);
  const updateRoleMutation = useUpdatePagePermissionRoleMutation();
  const removeMutation = useRemovePagePermissionMutation();

  const {
    data,
    isLoading,
    isError,
    isFetching,
    refetch,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = usePagePermissionsQuery(pageId);

  const sentinelRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && hasNextPage && !isFetchingNextPage) {
          fetchNextPage();
        }
      },
      { root: viewportRef.current, threshold: 0.1 },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  const handleRoleChange = async (
    memberId: string,
    type: "user" | "group",
    newRole: string,
  ) => {
    // CCC #1172: the mutation reports the outcome; the rejection is handled there.
    try {
      await updateRoleMutation.mutateAsync({
        pageId,
        role: newRole as PagePermissionRole,
        ...(type === "user" ? { userId: memberId } : { groupId: memberId }),
      });
    } catch {
      /* reported by the mutation */
    }
  };

  const handleRemove = (memberId: string, type: "user" | "group") => {
    modals.openConfirmModal({
      title: t("Remove access"),
      children: (
        <Text size="sm">
          {t(
            "Are you sure you want to remove this member's access to the page?",
          )}
          {type === "user" && ` ${t("Their AI agent loses access too.")}`} {/* CCC #1180 */}
        </Text>
      ),
      centered: true,
      labels: { confirm: t("Remove"), cancel: t("Cancel") },
      confirmProps: { color: "red" },
      onConfirm: async () => {
        try {
          await removeMutation.mutateAsync({
            pageId,
            ...(type === "user"
              ? { userIds: [memberId] }
              : { groupIds: [memberId] }),
          });
        } catch {
          /* CCC #1172: reported by the mutation */
        }
      },
    });
  };

  const members = data?.pages.flatMap((page) => page.items) ?? [];
  // In remote mode, the real addresses the platform returns only to a workspace or space administrator (never the
  // synthetic one); asked only by a viewer who can manage the list, so a read-only viewer never calls the
  // administrator-only lookup.
  const emails = usePagePeopleEmails(pageId, canManage ? members.filter((m) => m.type === "user") : undefined);

  const sortedMembers = [...members].sort((a, b) => {
    if (a.type === "user" && a.id === currentUser?.id) return -1;
    if (b.type === "user" && b.id === currentUser?.id) return 1;
    if (a.type === "group" && b.type === "user") return -1;
    if (a.type === "user" && b.type === "group") return 1;
    return 0;
  });

  if (isLoading) {
    return (
      <Center py="md">
        <Loader size="sm" />
      </Center>
    );
  }

  // CCC #1172: a failed read says so and offers Retry; an empty list would read as "nobody has access".
  if (isError) {
    return (
      <Group justify="space-between" align="center">
        <Text size="sm" c="dimmed" role="alert">
          {t("Couldn't load the access list.")}
        </Text>
        <Button variant="default" size="xs" loading={isFetching} onClick={() => refetch()}>
          {t("Retry")}
        </Button>
      </Group>
    );
  }

  if (members.length === 0) {
    return null;
  }

  return (
    <>
      <Group justify="space-between" align="center">
        <Text size="sm" fw={500}>
          {t("People with access")}
        </Text>
        {/* CCC #1172: a real button (keyboard reachable); the caller asks for confirmation. */}
        {canManage && members.length > 0 && (
          <Button
            variant="subtle"
            color="gray"
            size="compact-sm"
            className={classes.touchTarget}
            disabled={removeAllDisabled}
            loading={removeAllLoading}
            aria-describedby={removeAllDescribedBy}
            onClick={() => onRemoveAll?.()}
          >
            {t("Remove all")}
          </Button>
        )}
      </Group>

      <ScrollArea.Autosize mah={400} viewportRef={viewportRef}>
        {sortedMembers.map((member) => (
          <PagePermissionItem
            key={`${member.type}-${member.id}`}
            member={member}
            onRoleChange={handleRoleChange}
            onRemove={handleRemove}
            disabled={!canManage}
            email={member.type === "user" ? emails.get(member.id) : undefined}
            // CCC: disabled while the tab's restrict/unrestrict or this list's own role change or removal is pending.
            busy={busy || updateRoleMutation.isPending || removeMutation.isPending}
          />
        ))}

        <div ref={sentinelRef} style={{ height: 1 }} />

        {isFetchingNextPage && (
          <Center py="xs">
            <Loader size="xs" />
          </Center>
        )}
      </ScrollArea.Autosize>
    </>
  );
}
