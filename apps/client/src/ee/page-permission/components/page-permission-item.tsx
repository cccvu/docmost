import { Menu, Text, UnstyledButton, Group } from "@mantine/core";
import { IconChevronDown, IconCheck } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { useAtomValue } from "jotai";
import { CustomAvatar } from "@/components/ui/custom-avatar";
import { AutoTooltipText } from "@/components/ui/auto-tooltip-text";
import { IconGroupCircle } from "@/components/icons/icon-people-circle";
import { userAtom } from "@/features/user/atoms/current-user-atom";
import { formatMemberCount } from "@/lib";
import { isNativeAuthEnabled } from "@/features/auth-native/lib/auth-mode";
import {
  IPagePermissionMember,
  PagePermissionRole,
} from "@/ee/page-permission/types/page-permission.types";
import {
  pagePermissionRoleData,
  getPagePermissionRoleLabel,
} from "@/ee/page-permission/types/page-permission-role-data";
import classes from "./page-permission.module.css";

// CCC (wiki-v2 #797): role order, for offering a group grant only its current role or lower.
const ROLE_RANK: Record<string, number> = {
  [PagePermissionRole.READER]: 1,
  [PagePermissionRole.WRITER]: 2,
};
const roleRank = (role: string): number => ROLE_RANK[role] ?? 0;

type PagePermissionItemProps = {
  member: IPagePermissionMember;
  onRoleChange: (memberId: string, type: "user" | "group", role: string) => void;
  onRemove: (memberId: string, type: "user" | "group") => void;
  disabled?: boolean;
  email?: string; // remote mode: the real address, when the platform returned one
  busy?: boolean; // CCC: an access change is in flight; the trigger stays enabled so it keeps focus
};

export function PagePermissionItem({
  member,
  onRoleChange,
  onRemove,
  disabled,
  email,
  busy,
}: PagePermissionItemProps) {
  const { t } = useTranslation();
  const currentUser = useAtomValue(userAtom);
  const isCurrentUser = member.type === "user" && member.id === currentUser?.id;
  const roleLabel = getPagePermissionRoleLabel(member.role);
  // CCC #1172: the secondary line only when there is one. Remote mode sends neither field, and its Docmost email
  // is a synthetic address that is never shown.
  const secondary =
    member.type === "user"
      ? isNativeAuthEnabled() && member.email
        ? member.email
        : (email ?? null)
      : typeof member.memberCount === "number"
        ? formatMemberCount(member.memberCount, t)
        : null;

  return (
    <div className={classes.permissionItem}>
      <div className={classes.permissionItemInfo}>
        {member.type === "user" && (
          <CustomAvatar avatarUrl={member.avatarUrl} name={member.name} />
        )}
        {member.type === "group" && <IconGroupCircle />}

        <div className={classes.permissionItemDetails}>
          <AutoTooltipText
            fz="sm"
            fw={500}
            tooltipLabel={isCurrentUser ? `${member.name} (${t("You")})` : member.name}
          >
            {member.name}
            {isCurrentUser && <Text span c="dimmed"> ({t("You")})</Text>}
          </AutoTooltipText>
          {secondary && (
            <AutoTooltipText fz="xs" c="dimmed">
              {secondary}
            </AutoTooltipText>
          )}
        </div>
      </div>

      <div className={classes.permissionItemRole}>
        {isCurrentUser || disabled ? (
          <Text size="sm" c="dimmed">
            {t(roleLabel)}
          </Text>
        ) : (
          <Menu withArrow position="bottom-end">
            <Menu.Target>
              <UnstyledButton className={classes.touchTarget /* CCC #1172 */}>
                <Group gap={4}>
                  <Text size="sm">{t(roleLabel)}</Text>
                  <IconChevronDown size={14} />
                </Group>
              </UnstyledButton>
            </Menu.Target>

            <Menu.Dropdown>
              {/* CCC (wiki-v2 #797, INV-6): a group grant on a restricted page may be kept or
                  lowered, never raised — offer only its current role or lower. */}
              {pagePermissionRoleData
                .filter(
                  (role) =>
                    member.type !== "group" ||
                    roleRank(role.value) <= roleRank(member.role),
                )
                .map((role) => (
                <Menu.Item
                  key={role.value}
                  disabled={busy} // CCC: no second change while one is in flight
                  onClick={() => onRoleChange(member.id, member.type, role.value)}
                  rightSection={
                    role.value === member.role ? <IconCheck size={16} /> : null
                  }
                >
                  <div>
                    <Text size="sm">{t(role.label)}</Text>
                    <Text size="xs" c="dimmed">
                      {busy ? t("Saving…") : t(role.description) /* CCC */}
                    </Text>
                  </div>
                </Menu.Item>
              ))}
              <Menu.Divider />
              <Menu.Item
                color="red"
                disabled={busy} // CCC
                onClick={() => onRemove(member.id, member.type)}
              >
                {t("Remove access")}
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        )}
      </div>
    </div>
  );
}
