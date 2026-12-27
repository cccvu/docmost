import { useId } from "react";
import {
  Button,
  Center,
  Divider,
  Group,
  Loader,
  Stack,
  Switch,
  Text,
} from "@mantine/core";
import { modals } from "@mantine/modals";
import { useTranslation } from "react-i18next";
import { CustomAvatar } from "@/components/ui/custom-avatar";
import {
  PageAgentAccessState,
  useAgentAccessList,
  useClearAgentVeto,
  useDisableAgentAccess,
  useEnableAgentAccess,
  useSetAgentVeto,
} from "@/features/page-restriction/use-page-agent-access";

// NOT upstream Docmost code. #1180: Share → Access, the AI agent controls. The server is the boundary; these
// components mirror it. The person's own section never calls an admin read.

/** The signed-in person's own switch, and nothing about anyone else. */
export function PageAgentAccess({ access }: { access: PageAgentAccessState }) {
  if (!access.pageId) return null;
  return (
    <OwnAgentSection
      key={access.pageId}
      pageId={access.pageId}
      access={access}
    />
  );
}

function OwnAgentSection({
  pageId,
  access,
}: {
  pageId: string;
  access: PageAgentAccessState;
}) {
  const { t } = useTranslation();
  const enable = useEnableAgentAccess(pageId);
  const disable = useDisableAgentAccess(pageId);
  const { info, failed, loading, retry } = access;
  const pending = enable.isPending || disable.isPending;

  // Turning off stays possible when the read fails: the server needs no more than the session for it.
  if (failed) {
    return (
      <Stack align="center" gap="xs" py="md">
        <Text size="sm" c="dimmed" role="alert">
          {t("Couldn't load your AI agent setting.")}
        </Text>
        <Group gap="xs">
          <Button variant="default" size="xs" onClick={retry}>
            {t("Retry")}
          </Button>
          <Button
            variant="subtle"
            color="gray"
            size="xs"
            loading={disable.isPending}
            onClick={() => disable.mutate()}
          >
            {t("Turn off AI agent access")}
          </Button>
        </Group>
        {disable.isSuccess && (
          <Text size="xs" c="dimmed" role="status">
            {t("AI agent access is off for this page.")}
          </Text>
        )}
      </Stack>
    );
  }
  if (loading) {
    return (
      <Center py="md">
        <Loader size="sm" />
      </Center>
    );
  }
  if (!info?.applicable) return null;

  const { optedIn, vetoed, canManageVeto } = info;
  return (
    <Stack gap="xs" mb="md">
      <Text size="sm" fw={500}>
        {t("Your AI agent")}
      </Text>
      {/* readOnly, never disabled: it keeps focus and its description is still read out. */}
      <Switch
        size="sm"
        labelPosition="left"
        label={t("Let my AI agent use this page")}
        aria-label={t("Let my AI agent use this page")} // the wrapping label would add the description to the name
        description={
          vetoed
            ? t("A space admin has turned off AI agent access for this page.")
            : t(
                "Every AI agent you have connected can read this page, and edit it if you can, but never more than you can or than you allowed when you connected it. Includes its history, comments and attachments, not its sub-pages. It may take a moment to apply.",
              )
        }
        checked={optedIn}
        readOnly={vetoed || pending}
        aria-disabled={vetoed || undefined}
        aria-busy={pending || undefined}
        onChange={(event) => {
          if (vetoed || pending) return;
          if (event.currentTarget.checked) enable.mutate();
          else disable.mutate();
        }}
      />
      {canManageVeto && <Divider mt="xs" />}
    </Stack>
  );
}

/** The admin's veto and the list of people who opted in; renders only where the server says so. */
export function PageAgentVeto({ access }: { access: PageAgentAccessState }) {
  if (!access.pageId || !access.info?.canManageVeto) return null;
  return (
    <VetoSection
      key={access.pageId}
      pageId={access.pageId}
      vetoed={access.info.vetoed}
    />
  );
}

function VetoSection({ pageId, vetoed }: { pageId: string; vetoed: boolean }) {
  const { t } = useTranslation();
  const setVeto = useSetAgentVeto(pageId);
  const clearVeto = useClearAgentVeto(pageId);
  const pending = setVeto.isPending || clearVeto.isPending;

  const confirmVeto = () =>
    modals.openConfirmModal({
      title: t("Block AI agents on this page?"),
      children: (
        <Text size="sm">
          {t("Turning this off removes everyone's opt-in.")}
        </Text>
      ),
      centered: true,
      labels: { confirm: t("Turn off"), cancel: t("Cancel") },
      confirmProps: { color: "red" },
      closeButtonProps: { "aria-label": t("Close") },
      cancelProps: { "data-autofocus": true },
      onConfirm: () => setVeto.mutate(),
    });

  return (
    <Stack gap="xs" mt="md">
      <Divider />
      <Text size="sm" fw={500}>
        {t("AI agents")}
      </Text>
      <Switch
        size="sm"
        labelPosition="left"
        label={t("Allow people's own AI agents")}
        aria-label={t("Allow people's own AI agents")}
        description={t(
          "People with access can each let their own AI agent use this page. Turning this off removes everyone's opt-in.",
        )}
        checked={!vetoed}
        readOnly={pending}
        aria-busy={pending || undefined}
        onChange={(event) => {
          if (pending) return;
          if (event.currentTarget.checked) clearVeto.mutate();
          else confirmVeto();
        }}
      />
      <OptedInList pageId={pageId} />
    </Stack>
  );
}

function OptedInList({ pageId }: { pageId: string }) {
  const { t } = useTranslation();
  const labelId = useId();
  const {
    data,
    isLoading,
    isError,
    isFetching,
    refetch,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useAgentAccessList(pageId);

  if (isLoading) {
    return (
      <Center py="xs">
        <Loader size="xs" />
      </Center>
    );
  }
  // A failed read says so; an empty list would read as "nobody opted in".
  if (isError) {
    return (
      <Group justify="space-between">
        <Text size="sm" c="dimmed" role="alert">
          {t("Couldn't load who has opted in.")}
        </Text>
        <Button
          variant="default"
          size="xs"
          loading={isFetching}
          onClick={() => refetch()}
        >
          {t("Retry")}
        </Button>
      </Group>
    );
  }
  const people = data?.pages.flatMap((page) => page.items) ?? [];
  if (people.length === 0) {
    return (
      <Text size="xs" c="dimmed">
        {t("No one has opted in yet.")}
      </Text>
    );
  }
  return (
    <Stack gap="xs">
      <Text size="xs" c="dimmed" id={labelId}>
        {t("People who opted in")}
      </Text>
      <Stack
        component="ul"
        gap="xs"
        m={0}
        p={0}
        mah={240}
        style={{ listStyle: "none", overflowY: "auto" }}
        aria-labelledby={labelId}
      >
        {people.map((person) => (
          <Group component="li" key={person.userId} gap="sm" wrap="nowrap">
            <CustomAvatar avatarUrl={person.avatarUrl} name={person.name} />
            <Text size="sm" truncate>
              {person.name}
            </Text>
          </Group>
        ))}
      </Stack>
      {hasNextPage && (
        <Button
          variant="subtle"
          size="compact-sm"
          loading={isFetchingNextPage}
          onClick={() => fetchNextPage()}
        >
          {t("Load more")}
        </Button>
      )}
    </Stack>
  );
}
