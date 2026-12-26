import { Group, Loader, Menu, Text, UnstyledButton } from "@mantine/core";
import {
  IconChevronDown,
  IconLock,
  IconShieldLock,
  IconCheck,
} from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import type { Ref } from "react";
import classes from "./page-permission.module.css";

type AccessLevel = "open" | "restricted";

type GeneralAccessSelectProps = {
  value: AccessLevel;
  onChange: (value: AccessLevel) => void;
  disabled?: boolean;
  hasInheritedRestriction?: boolean;
  // CCC #1172: a refused change is offered disabled, with the reason as its description.
  openDisabledReason?: string | null;
  restrictDisabledReason?: string | null;
  targetRef?: Ref<HTMLButtonElement>; // CCC #1172: where the tab returns focus after an unrestrict
  busy?: boolean; // CCC: a change is in flight; the trigger stays enabled so it keeps focus
  describedBy?: string; // CCC: the id of the visible reason a setting is unavailable
};

export function GeneralAccessSelect({
  value,
  onChange,
  disabled,
  hasInheritedRestriction,
  openDisabledReason,
  restrictDisabledReason,
  targetRef,
  busy,
  describedBy,
}: GeneralAccessSelectProps) {
  const { t } = useTranslation();

  const isDirectlyRestricted = value === "restricted";
  const showInheritedState = hasInheritedRestriction && !isDirectlyRestricted;

  // CCC #1172: a page's own access list replaces its parent's; restrictions never stack.
  const currentLabel = showInheritedState
    ? t("Restricted by a parent page")
    : isDirectlyRestricted
      ? t("Restricted")
      : t("Open");

  const currentDescription = showInheritedState
    ? t("Restrict this page to give it its own access list")
    : isDirectlyRestricted
      ? t("Only people listed below can open this page")
      : t("Everyone in this space can open this page");

  const CurrentIcon = showInheritedState
    ? IconShieldLock
    : isDirectlyRestricted
      ? IconLock
      : IconShieldLock;

  const accessOptions = [
    {
      value: "open" as const,
      label: t("Open"),
      description: t("Everyone in this space can open it"),
      disabledReason: openDisabledReason,
      icon: IconShieldLock,
    },
    {
      value: "restricted" as const,
      label: t("Restricted"),
      description: t("Only people on its own access list can open it"),
      disabledReason: restrictDisabledReason,
      icon: IconLock,
    },
  ];

  return (
    <Menu withArrow disabled={disabled}>
      <Menu.Target>
        <UnstyledButton
          ref={targetRef}
          className={classes.generalAccessBox}
          disabled={disabled}
          aria-busy={busy || undefined}
          aria-describedby={describedBy}
          data-testid="general-access-select" // CCC #1172: stable e2e handle
        >
          <div
            className={`${classes.generalAccessIcon} ${isDirectlyRestricted || showInheritedState ? classes.generalAccessIconRestricted : ""}`}
          >
            <CurrentIcon size={18} stroke={1.5} />
          </div>
          <div style={{ flex: 1 }}>
            <Group gap={4}>
              <Text size="sm" fw={500}>
                {currentLabel}
              </Text>
              {busy ? <Loader size={14} /> : !disabled && <IconChevronDown size={14} />}
            </Group>
            <Text size="xs" c="dimmed">
              {currentDescription}
            </Text>
          </div>
        </UnstyledButton>
      </Menu.Target>

      {/* CCC #1172: never wider than the viewport, so a long reason wraps instead of scrolling the page. */}
      <Menu.Dropdown maw="calc(100vw - 2rem)">
        {accessOptions.map((option) => (
          <Menu.Item
            key={option.value}
            disabled={busy || !!option.disabledReason} // CCC: no second pick while a change is in flight; each option reads "Saving…"
            onClick={() => !option.disabledReason && onChange(option.value)}
            leftSection={<option.icon size={16} stroke={1.5} />}
            rightSection={
              // CCC: a page restricted only by its parent is neither open nor restricted on its own.
              option.value === value && !showInheritedState ? <IconCheck size={16} /> : null
            }
          >
            <div>
              <Text size="sm">{option.label}</Text>
              <Text size="xs" c="dimmed">
                {busy ? t("Saving…") : option.disabledReason || option.description}
              </Text>
            </div>
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}
