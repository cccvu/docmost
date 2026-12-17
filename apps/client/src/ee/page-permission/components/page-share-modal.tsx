import { useEffect, useState } from "react";
import {
  Button,
  Indicator,
  Loader,
  Modal,
  Tabs,
  Center,
  Stack,
  Text,
} from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { useModals } from "@mantine/modals"; // CCC #1172
import { IconWorld, IconLock } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { useParams } from "react-router-dom";
import { extractPageSlugId } from "@/lib";
import { usePageQuery } from "@/features/page/queries/page-query";
import { usePageRestrictionInfoQuery } from "@/ee/page-permission/queries/page-permission-query";
import { PagePermissionTab } from "@/ee/page-permission";
import { PublishTab } from "./publish-tab";
import { ShareExpiry } from "@/features/share-lifecycle/share-expiry";
import { useShareForPageQuery } from "@/features/share/queries/share-query";
import { useAtom } from "jotai";
import { workspaceAtom } from "@/features/user/atoms/current-user-atom";
import { useSpaceQuery } from "@/features/space/queries/space-query";
// CCC #1172: Access is the fork's page restriction (remote mode), shown to space admins only.
import { usePageRestrictionsAvailable } from "@/features/feature-availability/feature-gate";
import { useSpaceAbility } from "@/features/space/permissions/use-space-ability";
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from "@/features/space/permissions/permissions.type";

type PageShareModalProps = {
  readOnly?: boolean;
};

export function PageShareModal({ readOnly }: PageShareModalProps) {
  const { t } = useTranslation();
  const { pageSlug, spaceSlug } = useParams();
  const pageSlugId = extractPageSlugId(pageSlug);
  const [opened, { open, close }] = useDisclosure(false);
  // CCC #1172: Esc on a confirmation opened from this dialog closes only that confirmation, not the dialog too. In a
  // browser the confirmation's own Esc listener runs first and React re-renders before ours runs, so ours stays off
  // until the next task, not just while a confirmation is open.
  const { modals: openConfirms } = useModals();
  const confirmOpen = openConfirms.length > 0;
  const [escapeHeld, setEscapeHeld] = useState(false);
  if (confirmOpen && !escapeHeld) setEscapeHeld(true);
  useEffect(() => {
    if (confirmOpen || !escapeHeld) return;
    const timer = setTimeout(() => setEscapeHeld(false), 0);
    return () => clearTimeout(timer);
  }, [confirmOpen, escapeHeld]);
  const [workspace] = useAtom(workspaceAtom);
  const { data: space } = useSpaceQuery(spaceSlug);
  // CCC #1172: recomputed every render, so the tab appears once the space query lands.
  const restrictionsAvailable = usePageRestrictionsAvailable();
  const spaceAbility = useSpaceAbility(space?.membership?.permissions);
  const hasPagePermissions =
    restrictionsAvailable &&
    spaceAbility.can(SpaceCaslAction.Manage, SpaceCaslSubject.Settings);
  const [selectedTab, setActiveTab] = useState<string | null>("publish");
  const activeTab =
    selectedTab === "access" && !hasPagePermissions ? "publish" : selectedTab;

  const workspaceSharingDisabled = workspace?.settings?.sharing?.disabled === true;
  const spaceSharingDisabled = space?.settings?.sharing?.disabled === true;

  const { data: page } = usePageQuery({ pageId: pageSlugId });
  const pageId = page?.id;
  const isRestricted = page?.permissions?.hasRestriction ?? false;

  const { data: share } = useShareForPageQuery(pageId);
  const isPubliclyShared = !!share;

  const {
    data: restrictionInfo,
    isError: restrictionError,
    isFetching: restrictionFetching,
    refetch: refetchRestriction,
  } = usePageRestrictionInfoQuery(opened && hasPagePermissions ? pageId : undefined);

  return (
    <>
      <Button
        style={{ border: "none" }}
        size="compact-sm"
        leftSection={
          isRestricted ? (
            <Indicator color="red" offset={5} withBorder>
              <IconLock size={20} stroke={1.5} />
            </Indicator>
          ) : isPubliclyShared ? (
            <Indicator color="green" offset={5} withBorder>
              <IconWorld size={20} stroke={1.5} />
            </Indicator>
          ) : null
        }
        variant="default"
        onClick={() => {
          setActiveTab(isPubliclyShared ? "publish" : hasPagePermissions ? "access" : "publish");
          open();
        }}
      >
        {t("Share")}
      </Button>

      <Modal
        opened={opened}
        onClose={close}
        closeOnEscape={!confirmOpen && !escapeHeld}
        title={t("Share")}
        size={600}
        closeButtonProps={{ "aria-label": t("Close") }}
      >
        <Tabs value={activeTab} color="dark" onChange={setActiveTab}>
          <Tabs.List mb="md">
            {/* CCC hide-paid, #1172: the Access tab only where page restriction is served
                (remote mode) and the user administers the space; otherwise hidden, never an upgrade message. */}
            {hasPagePermissions && (
              <Tabs.Tab value="access">{t("Access")}</Tabs.Tab>
            )}
            <Tabs.Tab
              value="publish"
              rightSection={
                isPubliclyShared ? (
                  <Indicator color="green" size={8} processing />
                ) : null
              }
            >
              {t("Publish")}
            </Tabs.Tab>
          </Tabs.List>

          {hasPagePermissions && (
            <Tabs.Panel value="access">
              {/* CCC #1172: a failed read offers Retry, never an endless spinner or stale settings. */}
              {restrictionError ? (
                <Stack align="center" gap="xs" py="xl">
                  <Text size="sm" c="dimmed" role="alert">
                    {t("Couldn't load this page's access settings.")}
                  </Text>
                  <Button
                    variant="default"
                    size="xs"
                    loading={restrictionFetching}
                    onClick={() => refetchRestriction()}
                  >
                    {t("Retry")}
                  </Button>
                </Stack>
              ) : !pageId || !restrictionInfo ? (
                <Center py="xl">
                  <Loader size="sm" />
                </Center>
              ) : (
                <PagePermissionTab
                  pageId={pageId}
                  restrictionInfo={restrictionInfo}
                />
              )}
            </Tabs.Panel>
          )}

          <Tabs.Panel value="publish">
            <PublishTab
              pageId={pageId}
              readOnly={readOnly}
              isRestricted={isRestricted}
              workspaceSharingDisabled={workspaceSharingDisabled}
              spaceSharingDisabled={spaceSharingDisabled}
            />
            {/* CCC #335: link expiry (fork-owned; remote mode, direct shares only) */}
            <ShareExpiry
              pageId={pageId}
              readOnly={readOnly}
              isRestricted={isRestricted}
              workspaceSharingDisabled={workspaceSharingDisabled}
              spaceSharingDisabled={spaceSharingDisabled}
            />
          </Tabs.Panel>
        </Tabs>
      </Modal>
    </>
  );
}
