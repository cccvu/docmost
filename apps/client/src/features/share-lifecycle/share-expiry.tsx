// CCC (fork-owned): the "Link expires" control in the page share modal's Publish tab (#335, ADR 0032).
//
// Remote mode only. It renders for a page that is shared DIRECTLY (share level 0), is not restricted, and
// whose workspace and space allow sharing: the same states in which `PublishTab` shows its share controls.
// An inherited share (level > 0) belongs to the ancestor's modal. All of this is UX gating; the server
// re-checks `edit` and `share` on every change and enforces expiry on every public read.
//
// The Select is an action picker: choosing a duration sets the expiry to now + that duration, so choosing
// the same duration again renews the link. It therefore shows no selected duration (only "Never", which
// is a state, not a countdown), and every duration choice fires a change.
import { useEffect, useId, useRef } from "react";
import { Button, Group, Select, Stack, Text } from "@mantine/core";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { isNativeAuthEnabled } from "@/features/auth-native/lib/auth-mode.ts";
import { useShareForPageQuery } from "@/features/share/queries/share-query";
import {
  errorStatus,
  useSetShareExpiryMutation,
  useShareExpiryQuery,
} from "./share-expiry-query";
import { ShareExpiryDays } from "./share-expiry-service";

export type ShareExpiryProps = {
  pageId: string | undefined;
  readOnly?: boolean;
  isRestricted?: boolean;
  workspaceSharingDisabled?: boolean;
  spaceSharingDisabled?: boolean;
};

const NEVER = "never";

// Keep in step with the server's accepted presets (`SetShareExpiryDto`'s `@IsIn`, which rejects any other value).
function toDays(value: string): ShareExpiryDays | undefined {
  if (value === NEVER) return null;
  const n = Number(value);
  return n === 7 || n === 30 || n === 90 || n === 365 ? n : undefined;
}

export function ShareExpiry({
  pageId,
  readOnly,
  isRestricted,
  workspaceSharingDisabled,
  spaceSharingDisabled,
}: ShareExpiryProps) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const remote = !isNativeAuthEnabled();
  const stateId = useId();
  const hintId = useId();
  const errorId = useId();
  const selectRef = useRef<HTMLInputElement>(null);
  const stateRef = useRef<HTMLParagraphElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  // Set by Retry: once that fetch ends, focus moves to what replaced the button instead of dropping to the page,
  // unless the user has put focus somewhere else meanwhile.
  const focusAfterRetry = useRef(false);
  const focusLost = () => document.activeElement === null || document.activeElement === document.body;

  const { data: share } = useShareForPageQuery(remote ? pageId : undefined);
  const eligible =
    remote &&
    !isRestricted &&
    !workspaceSharingDisabled &&
    !spaceSharingDisabled &&
    !!share?.id &&
    share.level === 0;

  const expiryQuery = useShareExpiryQuery(eligible ? share.id : undefined);
  const setExpiry = useSetShareExpiryMutation();
  const notFound = expiryQuery.isError && errorStatus(expiryQuery.error) === 404;

  // A 404 means the share is no longer live (expired, or unpublished elsewhere): let the Publish tab
  // re-read the page's share state instead of offering a dead link.
  useEffect(() => {
    if (notFound) {
      queryClient.invalidateQueries({ queryKey: ["share-for-page"] });
    }
  }, [notFound, queryClient]);

  const describedBy = readOnly ? stateId : `${stateId} ${hintId}`;
  // Mantine's Input overwrites a passed `aria-describedby` with its own wrapper-derived value (empty
  // here), so the pointer to our text is set on the rendered input.
  const ready = eligible && !notFound && expiryQuery.isSuccess;
  useEffect(() => {
    if (ready) selectRef.current?.setAttribute("aria-describedby", describedBy);
  }, [ready, describedBy]);
  useEffect(() => {
    if (!ready || !focusAfterRetry.current) return;
    focusAfterRetry.current = false;
    if (!focusLost()) return;
    // A disabled select cannot take focus; the expiry text can (tabIndex -1).
    (selectRef.current && !selectRef.current.disabled ? selectRef.current : stateRef.current)?.focus();
  }, [ready]);
  // A failed Retry mounts a new button (with nothing cached the query is pending while it refetches).
  // `errorUpdatedAt` moves on every failure; clearing the flag keeps a later load from taking focus.
  useEffect(() => {
    if (!expiryQuery.isError || !focusAfterRetry.current) return;
    focusAfterRetry.current = false;
    if (focusLost()) retryRef.current?.focus();
  }, [expiryQuery.isError, expiryQuery.errorUpdatedAt]);

  if (!eligible || notFound || expiryQuery.isPending) return null;

  if (expiryQuery.isError) {
    return (
      <Group gap="xs" mt="sm" wrap="nowrap">
        <Text size="xs" c="dimmed" id={errorId}>
          {t("Couldn't load the link expiry.")}
        </Text>
        <Button
          ref={retryRef}
          aria-describedby={errorId}
          size="compact-xs"
          variant="subtle"
          loading={expiryQuery.isFetching}
          onClick={() => {
            focusAfterRetry.current = true;
            expiryQuery.refetch();
          }}
        >
          {t("Retry")}
        </Button>
      </Group>
    );
  }

  const expiresAt = expiryQuery.data?.expiresAt ?? null;
  const formatted = expiresAt
    ? new Date(expiresAt).toLocaleDateString(i18n.language, {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : "";

  const options = [
    { value: "7", label: t("7 days") },
    { value: "30", label: t("30 days") },
    { value: "90", label: t("90 days") },
    { value: "365", label: t("1 year") },
    { value: NEVER, label: t("Never") },
  ];

  const handleChange = (value: string | null) => {
    if (value == null) return;
    const expiresInDays = toDays(value);
    if (expiresInDays === undefined) return;
    setExpiry.mutate({ shareId: share.id, expiresInDays });
  };

  return (
    <Stack gap={4} mt="sm">
      <Group justify="space-between" wrap="nowrap" gap="xl">
        <div>
          <Text size="sm">{t("Link expires")}</Text>
          <Text size="xs" c="dimmed" id={stateId} ref={stateRef} tabIndex={-1} data-testid="share-expiry-state">
            {expiresAt
              ? t("Expires on {{date}}", { date: formatted })
              : t("Never expires")}
          </Text>
          {!readOnly && (
            <Text size="xs" c="dimmed" id={hintId}>
              {t("Durations are counted from today.")}
            </Text>
          )}
        </div>
        <Select
          size="xs"
          w={130}
          aria-label={t("Link expires")}
          ref={selectRef}
          data={options}
          value={expiresAt === null ? NEVER : null}
          placeholder={t("Change")}
          allowDeselect={false}
          checkIconPosition="right"
          disabled={readOnly || setExpiry.isPending}
          onChange={handleChange}
        />
      </Group>
    </Stack>
  );
}
