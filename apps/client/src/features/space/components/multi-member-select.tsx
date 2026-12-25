import React, { useMemo, useRef, useState } from "react";
import { useDebouncedValue } from "@mantine/hooks";
import { Button, Flex, Group, MultiSelect, MultiSelectProps, Text } from "@mantine/core";
import { IGroup } from "@/features/group/types/group.types.ts";
import { useSearchSuggestionsQuery } from "@/features/search/queries/search-query.ts";
import { CustomAvatar } from "@/components/ui/custom-avatar.tsx";
import { IUser } from "@/features/user/types/user.types.ts";
import { IconGroupCircle } from "@/components/icons/icon-people-circle.tsx";
import { useTranslation } from "react-i18next";
import { isNativeAuthEnabled } from "@/features/auth-native/lib/auth-mode";
import { useSpacePeopleEmails } from "@/features/page-restriction/use-space-people-emails";

interface MultiMemberSelectProps {
  value?: string[];
  onChange: (value: string[]) => void;
  /** CCC (wiki-v2 #797): offer groups too (default). `false` for a restricted page, which
      takes per-person grants only (INV-6: the server refuses every group grant there). */
  includeGroups?: boolean;
  /** CCC (wiki-v2 #1172): helper text under the field (announced with it). */
  description?: string;
  /** CCC (wiki-v2 #1175): in remote mode, a space administrator is offered only this space's viewers. */
  spaceId?: string;
}

const renderMultiSelectOption: MultiSelectProps["renderOption"] = ({
  option,
}) => (
  <Group gap="sm" wrap="nowrap">
    {option["type"] === "user" && (
      <CustomAvatar
        avatarUrl={option["avatarUrl"]}
        size={20}
        name={option.label}
      />
    )}
    {option["type"] === "group" && <IconGroupCircle />}
    <div>
      <Text size="sm" lineClamp={1}>{option.label}</Text>
      {option["type"] === "user" && option["email"] && (
        <Text size="xs" c="dimmed" lineClamp={1}>{option["email"]}</Text>
      )}
    </div>
  </Group>
);

export function MultiMemberSelect({
  value,
  onChange,
  includeGroups = true,
  description,
  spaceId,
}: MultiMemberSelectProps) {
  const { t } = useTranslation();
  const [searchValue, setSearchValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const [debouncedQuery] = useDebouncedValue(searchValue, 500);
  const { data: suggestion, isFetching, isError, refetch } = useSearchSuggestionsQuery({
    query: debouncedQuery,
    includeUsers: true,
    includeGroups,
    spaceId,
  });
  // In remote mode, the real address the platform returns only to a workspace or space administrator (never the
  // synthetic one).
  const emails = useSpacePeopleEmails(spaceId, isError ? undefined : suggestion?.users);

  // CCC: options come from the current answer only, so a failed search never keeps the last one's list.
  const data = useMemo(() => {
    const newData = [];
    if (suggestion && !isError) {
      // Extract user and group items
      const userItems = suggestion?.users.map((user: IUser) => ({
        value: `user-${user.id}`,
        label: user.name,
        // CCC (wiki-v2 #1172): remote mode's Docmost email is a synthetic address, never shown.
        email: isNativeAuthEnabled() ? user.email : emails.get(user.id),
        avatarUrl: user.avatarUrl,
        type: "user",
      }));

      const groupItems = (includeGroups ? suggestion?.groups ?? [] : []).map((group: IGroup) => ({
        value: `group-${group.id}`,
        label: group.name,
        type: "group",
      }));

      if (userItems && userItems.length > 0) {
        newData.push({
          group: t("Select a user"),
          items: userItems,
        });
      }
      
      if (groupItems && groupItems.length > 0) {
        newData.push({
          group: t("Select a group"),
          items: groupItems,
        });
      }
    }
    return newData;
  }, [suggestion, isError, t, includeGroups, emails]);
  // CCC: "no match" only for a settled answer, never while typing, fetching or after a failure.
  const settled = searchValue && debouncedQuery === searchValue && !isFetching && !isError;
  // A failed search shows in the description slot, above the input, so a row aligned on the input stays level.
  const failure = isError && (
    <Flex component="span" gap="xs" align="center" mt={4}>
      <Text component="span" size="sm" c="red" role="alert">
        {t("Couldn't load suggestions.")}
      </Text>
      <Button
        variant="default"
        size="xs"
        loading={isFetching}
        // Focus goes to the search first: Retry disappears once the search succeeds.
        onClick={() => {
          inputRef.current?.focus();
          refetch();
        }}
      >
        {t("Retry")}
      </Button>
    </Flex>
  );

  return (
    <MultiSelect
      ref={inputRef}
      data={data}
      value={value}
      renderOption={renderMultiSelectOption}
      hidePickedOptions
      maxDropdownHeight={300}
      label={t("Add members")}
      description={failure ? <>{description}{failure}</> : description}
      placeholder={
        includeGroups ? t("Search for users and groups") : t("Search for users")
      }
      searchable
      searchValue={searchValue}
      onSearchChange={setSearchValue}
      filter={({ options }) => options}
      clearable
      variant="filled"
      onChange={onChange}
      maxValues={50}
      nothingFoundMessage={settled ? t("No matching people to add") : undefined}
    />
  );
}
