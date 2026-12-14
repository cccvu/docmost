import {
  Modal,
  Tabs,
  rem,
  Group,
  ScrollArea,
  Text,
  Alert,
  Anchor,
} from "@mantine/core";
import { IconInfoCircle } from "@tabler/icons-react";
import SpaceMembersList from "@/features/space/components/space-members.tsx";
import AddSpaceMembersModal from "@/features/space/components/add-space-members-modal.tsx";
import React from "react";
import SpaceDetails from "@/features/space/components/space-details.tsx";
import SpaceSecuritySettings from "@/features/space/components/space-security-settings.tsx";
import { useSpaceQuery } from "@/features/space/queries/space-query.ts";
import { useSpaceAbility } from "@/features/space/permissions/use-space-ability.ts";
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from "@/features/space/permissions/permissions.type.ts";
import { useTranslation } from "react-i18next";
import { useSpaceSecurityAvailable } from "@/features/feature-availability/feature-gate.tsx";
import { isNativeAuthEnabled } from "@/features/auth-native/lib/auth-mode.ts";
import { usePlatformAdminContext } from "@/features/admin-entry/use-platform-admin-context.ts";
import { OpensInNewTab } from "@/features/public/components/source-code-link.tsx";

interface SpaceSettingsModalProps {
  spaceId: string;
  opened: boolean;
  onClose: () => void;
}

export default function SpaceSettingsModal({
  spaceId,
  opened,
  onClose,
}: SpaceSettingsModalProps) {
  const { t } = useTranslation();
  const { data: space, isLoading } = useSpaceQuery(spaceId);

  const spaceRules = space?.membership?.permissions;
  const spaceAbility = useSpaceAbility(spaceRules);

  // CCC: the Security tab holds only paid space controls (public-sharing + viewer
  // comments). Hide the whole tab when neither is available so there's no empty tab.
  // The shared predicate calls both entitlement hooks unconditionally (see
  // feature-gate.tsx) — a bare `a || b` here would short-circuit the second hook.
  const hasSpaceSecurity = useSpaceSecurityAvailable();
  const canManageSettings = spaceAbility.can(
    SpaceCaslAction.Manage,
    SpaceCaslSubject.Settings,
  );
  const showSecurityTab = canManageSettings && hasSpaceSecurity;

  // CCC (issue: UI polish): in remote (platform) mode, space membership is owned by the
  // Admin Console — roles flow platform → SpiceDB → Docmost — so the native "Add space
  // members" / role / remove controls would write to the wrong place. Gate on the same
  // server-injected capability the native sign-in UI uses; in native/standalone mode the
  // native membership management is the source of truth and stays fully editable.
  const membershipManagedExternally = !isNativeAuthEnabled();

  return (
    <>
      <Modal.Root
        opened={opened}
        onClose={onClose}
        size={600}
        padding="xl"
        yOffset="10vh"
        xOffset={0}
        mah={400}
      >
        <Modal.Overlay />
        <Modal.Content style={{ overflow: "hidden" }}>
          <Modal.Header py={0}>
            <Modal.Title>
              <Text fw={500} lineClamp={1}>
                {space?.name}
              </Text>
            </Modal.Title>
            <Modal.CloseButton aria-label={t("Close")} />
          </Modal.Header>
          <Modal.Body>
            <div style={{ height: rem(600) }}>
              <Tabs color="dark" defaultValue="members">
                <Tabs.List>
                  <Tabs.Tab fw={500} value="general">
                    {t("Settings")}
                  </Tabs.Tab>
                  <Tabs.Tab fw={500} value="members">
                    {t("Members")}
                  </Tabs.Tab>
                  {showSecurityTab && (
                    <Tabs.Tab fw={500} value="security">
                      {t("Security")}
                    </Tabs.Tab>
                  )}
                </Tabs.List>

                <Tabs.Panel value="general">
                  <ScrollArea h={580} scrollbarSize={5} pr={8}>
                    <div style={{ paddingBottom: "100px" }}>
                      <SpaceDetails
                        spaceId={space?.id}
                        readOnly={spaceAbility.cannot(
                          SpaceCaslAction.Manage,
                          SpaceCaslSubject.Settings,
                        )}
                      />
                    </div>
                  </ScrollArea>
                </Tabs.Panel>

                <Tabs.Panel value="members">
                  {membershipManagedExternally ? (
                    <RemoteMembersNote
                      canManageMembers={spaceAbility.can(
                        SpaceCaslAction.Manage,
                        SpaceCaslSubject.Member,
                      )}
                    />
                  ) : (
                    <Group my="md" justify="flex-end">
                      {spaceAbility.can(
                        SpaceCaslAction.Manage,
                        SpaceCaslSubject.Member,
                      ) && <AddSpaceMembersModal spaceId={space?.id} />}
                    </Group>
                  )}

                  {/* CCC (wiki-v2 #797): in remote mode the native member list is not served (the
                      server's directoryRead refusal answers 404), so render only the note above —
                      an empty list would read as "this space has no members". */}
                  {!membershipManagedExternally && (
                    <SpaceMembersList
                      spaceId={space?.id}
                      readOnly={spaceAbility.cannot(
                        SpaceCaslAction.Manage,
                        SpaceCaslSubject.Member,
                      )}
                    />
                  )}
                </Tabs.Panel>

                {showSecurityTab && (
                  <Tabs.Panel value="security">
                    <ScrollArea h={580} scrollbarSize={5} pr={8}>
                      <div style={{ paddingBottom: "100px" }}>
                        <SpaceSecuritySettings
                          space={space}
                          readOnly={!canManageSettings}
                        />
                      </div>
                    </ScrollArea>
                  </Tabs.Panel>
                )}
              </Tabs>
            </div>
          </Modal.Body>
        </Modal.Content>
      </Modal.Root>
    </>
  );
}

// CCC (wiki-v2 UI cleanup, #858): the remote Members panel's note. The console link is only useful to
// someone who can change membership there: a platform workspace admin (including one whose admin
// session needs a fresh sign-in, "reauth": the console re-authenticates them) or a space member
// manager. Everyone else is told to ask a space admin. A child of the panel, so the admin-context
// query (the header's shared, cached one; space-details.tsx reads it too) is read only while the modal
// is open, and never in native mode. Hiding the link is not the control: the console and the platform
// decide every membership write.
function RemoteMembersNote({ canManageMembers }: { canManageMembers: boolean }) {
  const { t } = useTranslation();
  const platformAdminGate = usePlatformAdminContext();
  const canOpenConsoleForMembers =
    platformAdminGate !== "hidden" || canManageMembers;

  return (
    <Alert
      variant="light"
      color="gray"
      icon={<IconInfoCircle size={18} />}
      my="md"
    >
      {canOpenConsoleForMembers ? (
        <>
          {t(
            "Space membership is managed in the Admin Console. To add or remove members, or change their roles, open the Admin Console.",
          )}{" "}
          <Anchor href="/console" target="_blank" rel="noopener noreferrer">
            {t("Open the Admin Console")}
            <OpensInNewTab />
          </Anchor>
        </>
      ) : (
        t("Ask a space admin to change who has access.")
      )}
    </Alert>
  );
}
