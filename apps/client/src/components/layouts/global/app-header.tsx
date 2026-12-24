import {
  ActionIcon,
  Badge,
  Box,
  Group,
  Tooltip,
  UnstyledButton,
  VisuallyHidden,
} from "@mantine/core";
import classes from "./app-header.module.css";
import { Brand } from "@/features/brand/brand-logo";
import React from "react";
import TopMenu from "@/components/layouts/global/top-menu.tsx";
import { Link, useLocation } from "react-router-dom";
import { IconSparkles } from "@tabler/icons-react";
import useToggleAside from "@/hooks/use-toggle-aside.tsx";
import APP_ROUTE from "@/lib/app-route.ts";
import { useAtom } from "jotai";
import {
  desktopSidebarAtom,
  mobileSidebarAtom,
} from "@/components/layouts/global/hooks/atoms/sidebar-atom.ts";
import { useToggleSidebar } from "@/components/layouts/global/hooks/hooks/use-toggle-sidebar.ts";
import SidebarToggle from "@/components/ui/sidebar-toggle-button.tsx";
import { useTranslation } from "react-i18next";
import useTrial from "@/ee/hooks/use-trial.tsx";
import { getAppName, isCloud } from "@/lib/config.ts";
import {
  SearchControl,
  SearchMobileControl,
} from "@/features/search/components/search-control.tsx";
import {
  searchSpotlight,
  shareSearchSpotlight,
} from "@/features/search/constants.ts";
import { NotificationPopover } from "@/features/notification/components/notification-popover.tsx";
import { useAiChatAvailable } from "@/features/feature-availability/feature-gate";
// CCC seam (issue #57): platform-admin entry point → the standalone /console. Self-gating (renders only
// for a platform workspace admin); advisory-only, all authority is re-enforced server-side by the PDP.
import { AdminEntryLink } from "@/features/admin-entry/admin-entry-link.tsx";

export function AppHeader() {
  const { t } = useTranslation();
  const [mobileOpened] = useAtom(mobileSidebarAtom);
  const toggleMobile = useToggleSidebar(mobileSidebarAtom);

  const [desktopOpened] = useAtom(desktopSidebarAtom);
  const toggleDesktop = useToggleSidebar(desktopSidebarAtom);
  const { isTrial, trialDaysLeft } = useTrial();
  const location = useLocation();
  const toggleAside = useToggleAside();
  // CCC #858: the AI entitlement AND the workspace flag (the flag alone links to an unregistered /ai).
  const aiChatEnabled = useAiChatAvailable();

  const isPageRoute = location.pathname.includes("/p/");

  return (
    <>
      <Group h="100%" px="md" justify="space-between" wrap={"nowrap"}>
        <Group wrap="nowrap">
          <Tooltip label={t("Sidebar toggle")}>
            <SidebarToggle
              aria-label={t("Sidebar toggle")}
              opened={mobileOpened}
              onClick={toggleMobile}
              hiddenFrom="sm"
              size="sm"
            />
          </Tooltip>

          <Tooltip label={t("Sidebar toggle")}>
            {/* CCC: shift the desktop toggle left so it sits in the same vertical
                column as the collapsed rail's icons (both centered at x=26).
                translateX keeps it out of layout flow, so the brand lockup (x=70),
                the search box, and the right cluster all stay exactly in place;
                the mobile toggle (hiddenFrom=sm, above) is unaffected. The offset
                is rail-center(26) − the toggle's natural center (32px of header
                padding + 11px half-width = 43) = -17px. */}
            <SidebarToggle
              aria-label={t("Sidebar toggle")}
              opened={desktopOpened}
              onClick={toggleDesktop}
              visibleFrom="sm"
              size="sm"
              style={{ transform: "translateX(-17px)" }}
            />
          </Tooltip>

          {/* CCC (wiki-v2 #93): named by its content (WCAG 2.5.3 Label in Name): the lockup's own name, then a
              visually hidden suffix naming the destination. Each box carries its own suffix because only one is
              displayed per breakpoint; the icon-only box is decorative, so its suffix is the whole name. */}
          <Link to="/home" className={classes.brand}>
            {/* Compact V icon up to md; the full lockup + wordmark only on
                desktop (≥992px) where the header has room — avoids crowding the
                search/actions at the sm breakpoint. */}
            {/* icon-only V matches the lockup's V height (38) so it doesn't
                visibly resize when the wordmark drops at the md breakpoint. */}
            <Box hiddenFrom="md" className={classes.brandIcon}>
              <Brand variant="icon" height={38} />
              <VisuallyHidden>{`${getAppName()} home`}</VisuallyHidden>
            </Box>
            <Box visibleFrom="md" className={classes.brandIcon}>
              <Brand variant="lockup" height={38} />
              <Brand.HomeLinkSuffix />{/* CCC: the suffix fits the lockup (no comma after a text fallback) */}
            </Box>
          </Link>
        </Group>

        <div>
          <Group visibleFrom="sm">
            <SearchControl onClick={searchSpotlight.open} />
          </Group>
          <Group hiddenFrom="sm">
            <SearchMobileControl onSearch={searchSpotlight.open} />
          </Group>
        </div>

        <Group px={"xl"} wrap="nowrap">
          {aiChatEnabled && (
            <>
              <UnstyledButton
                component={Link}
                to="/ai"
                className={classes.link}
                visibleFrom="sm"
                onClick={(e: React.MouseEvent) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) {
                    return;
                  }
                  if (isPageRoute) {
                    e.preventDefault();
                    toggleAside("chat");
                  }
                }}
              >
                {t("AI Chat")}
              </UnstyledButton>
              <Tooltip label={t("AI Chat")} openDelay={250} withArrow>
                <ActionIcon
                  component={Link}
                  to="/ai"
                  variant="subtle"
                  color="gray"
                  size="sm"
                  hiddenFrom="sm"
                  aria-label={t("AI Chat")}
                  onClick={(e: React.MouseEvent) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) {
                      return;
                    }
                    if (isPageRoute) {
                      e.preventDefault();
                      toggleAside("chat");
                    }
                  }}
                >
                  <IconSparkles size={20} stroke={2} />
                </ActionIcon>
              </Tooltip>
            </>
          )}
          <AdminEntryLink />
          <NotificationPopover />
          {isCloud() && isTrial && trialDaysLeft !== 0 && (
            <Badge
              variant="light"
              style={{ cursor: "pointer" }}
              component={Link}
              to={APP_ROUTE.SETTINGS.WORKSPACE.BILLING}
              visibleFrom="xs"
            >
              {trialDaysLeft === 1
                ? "1 day left"
                : `${trialDaysLeft} days left`}
            </Badge>
          )}
          <TopMenu />
        </Group>
      </Group>
    </>
  );
}
