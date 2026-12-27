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
// CCC: the Access tab gate and the Esc rule (fork-owned).
import {
  useShareModalCloseOnEscape,
  useShareModalTabs,
} from "@/features/page-restriction/use-share-modal-gates";
// CCC #1180: AI agent controls on the Access tab (fork-owned).
import { PageAgentAccess, PageAgentVeto } from "@/features/page-restriction/page-agent-access";
import { usePageAgentAccess } from "@/features/page-restriction/use-page-agent-access";

type PageShareModalProps = {
  readOnly?: boolean;
};

export function PageShareModal({ readOnly }: PageShareModalProps) {
  const { t } = useTranslation();
  const { pageSlug, spaceSlug } = useParams();
  const pageSlugId = extractPageSlugId(pageSlug);
  const [opened, { open, close }] = useDisclosure(false);
  const closeOnEscape = useShareModalCloseOnEscape(); // CCC
  const [workspace] = useAtom(workspaceAtom);
  const { data: space } = useSpaceQuery(spaceSlug);

  const workspaceSharingDisabled = workspace?.settings?.sharing?.disabled === true;
  const spaceSharingDisabled = space?.settings?.sharing?.disabled === true;

  const { data: page } = usePageQuery({ pageId: pageSlugId });
  const pageId = page?.id;
  const isRestricted = page?.permissions?.hasRestriction ?? false;

  const { data: share } = useShareForPageQuery(pageId);
  const isPubliclyShared = !!share;

  const agentAccess = usePageAgentAccess(isRestricted ? pageId : undefined, opened); // CCC #1180
  const { hasPagePermissions, hasAccessTab, activeTab, setActiveTab } = useShareModalTabs(
    space?.membership?.permissions,
    agentAccess.showTab,
  ); // CCC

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
          // CCC #1180: a restricted page offers Access to anyone with an AI agent control; else it falls back.
          setActiveTab(!isPubliclyShared && (hasPagePermissions || isRestricted) ? "access" : "publish");
          open();
        }}
      >
        {t("Share")}
      </Button>

      <Modal
        opened={opened}
        onClose={close}
        closeOnEscape={closeOnEscape}
        title={t("Share")}
        size={600}
        closeButtonProps={{ "aria-label": t("Close") }}
      >
        <Tabs value={activeTab} color="dark" onChange={setActiveTab}>
          <Tabs.List mb="md">
            {/* CCC hide-paid, #1172/#1180: the Access tab only where page restriction is served (remote mode) and
                the user administers the space or has an AI agent control; otherwise hidden, never an upgrade message. */}
            {hasAccessTab && (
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

          {hasAccessTab && (
            <Tabs.Panel value="access">
              <PageAgentAccess access={agentAccess} />
              {/* CCC #1180: the admin body and its reads never render or run for a non-admin. */}
              {hasPagePermissions &&
                /* CCC #1172: a failed read offers Retry, never an endless spinner or stale settings. */
                (restrictionError ? (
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
                ))}
              {hasPagePermissions && <PageAgentVeto access={agentAccess} />}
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
