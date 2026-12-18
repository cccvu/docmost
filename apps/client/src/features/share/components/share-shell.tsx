import React, { useEffect, useMemo } from "react";
import {
  ActionIcon,
  AppShell,
  Box,
  Group,
  ScrollArea,
  Tooltip,
} from "@mantine/core";
import { useGetSharedPageTreeQuery } from "@/features/share/queries/share-query.ts";
import { useParams } from "react-router-dom";
import SharedTree from "@/features/share/components/shared-tree.tsx";
import { TableOfContents } from "@/features/editor/components/table-of-contents/table-of-contents.tsx";
import { readOnlyEditorAtom } from "@/features/editor/atoms/editor-atoms.ts";
import { ThemeToggle } from "@/components/theme-toggle.tsx";
import { useAtomValue, useSetAtom } from "jotai";
import { useAtom } from "jotai";
import {
  sharedPageFullWidthAtom,
  sharedPageTreeAtom,
  sharedTreeDataAtom,
} from "@/features/share/atoms/shared-page-atom";
import { buildSharedPageTree } from "@/features/share/utils";
import {
  desktopSidebarAtom,
  mobileSidebarAtom,
} from "@/components/layouts/global/hooks/atoms/sidebar-atom.ts";
import SidebarToggle from "@/components/ui/sidebar-toggle-button.tsx";
import { useTranslation } from "react-i18next";
import { useToggleSidebar } from "@/components/layouts/global/hooks/hooks/use-toggle-sidebar.ts";
import {
  ASIDE_WIDTH,
  HEADER_HEIGHT,
  NAVBAR_BREAKPOINT,
  SIDEBAR_WIDTH,
} from "@/features/layout/layout-tokens.ts";
import {
  mobileTableOfContentAsideAtom,
  tableOfContentAsideAtom,
} from "@/features/share/atoms/sidebar-atom.ts";
import { IconArrowsHorizontal, IconList } from "@tabler/icons-react";
import { useToggleToc } from "@/features/share/hooks/use-toggle-toc.ts";
import classes from "./share.module.css";
import {
  SearchControl,
  SearchMobileControl,
} from "@/features/search/components/search-control.tsx";
import { ShareSearchSpotlight } from "@/features/search/components/share-search-spotlight.tsx";
import { shareSearchSpotlight } from "@/features/search/constants";
import ShareBranding from '@/features/share/components/share-branding.tsx';
import { MAIN_CONTENT_ID, SkipToMain } from "@/components/ui/skip-to-main.tsx";
import { currentUserAtom } from "@/features/user/atoms/current-user-atom.ts";
import { PublicAuthButtons } from "@/features/public/components/public-auth-buttons.tsx";
import {
  SourceCodeFooter,
  SourceOfferScope,
} from "@/features/public/components/source-code-link.tsx";
import { AnnouncementBanner } from "@/features/announcements/announcement-banner.tsx";
import {
  shellHeaderHeight,
  useAnnouncement,
} from "@/features/announcements/use-announcement.ts";

const MemoizedSharedTree = React.memo(SharedTree);

// CCC (wiki-v2 #973, #986): the first screen below AppShell.Main's top padding (its `min-height: 100dvh` less the
// header offset and the TOP `padding`), so the box ends at the fold. Main's bottom padding comes after the footer.
// The 0rem fallbacks can only over-reserve if Mantine renames a variable (a fork test pins its AppShell.css rule).
const SHARE_CONTENT_MIN_HEIGHT =
  "calc(100dvh - var(--app-shell-header-offset, 0rem) - var(--app-shell-padding, 0rem))";
// CCC (wiki-v2 #973): room below the source offer for the fixed `ShareBranding` pill (bottom: 20, about 34 tall).
const SHARE_BRANDING_CLEARANCE = 64;

export default function ShareShell({
  children,
}: {
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const currentUser = useAtomValue(currentUserAtom);
  const [mobileOpened] = useAtom(mobileSidebarAtom);
  const [desktopOpened] = useAtom(desktopSidebarAtom);
  const toggleMobile = useToggleSidebar(mobileSidebarAtom);
  const toggleDesktop = useToggleSidebar(desktopSidebarAtom);

  const [tocOpened] = useAtom(tableOfContentAsideAtom);
  const [mobileTocOpened] = useAtom(mobileTableOfContentAsideAtom);
  const toggleTocMobile = useToggleToc(mobileTableOfContentAsideAtom);
  const toggleToc = useToggleToc(tableOfContentAsideAtom);
  const [fullWidth, setFullWidth] = useAtom(sharedPageFullWidthAtom);
  // CCC (wiki-v2 #939): the site announcement strip sits above the header row and adds its height.
  const announcement = useAnnouncement();

  const { shareId } = useParams();
  const { data } = useGetSharedPageTreeQuery(shareId);
  const readOnlyEditor = useAtomValue(readOnlyEditorAtom);

  // @ts-ignore
  const setSharedPageTree = useSetAtom(sharedPageTreeAtom);
  // @ts-ignore
  const setSharedTreeData = useSetAtom(sharedTreeDataAtom);

  // Build and set the tree data when it changes
  const treeData = useMemo(() => {
    if (!data?.pageTree) return null;
    return buildSharedPageTree(data.pageTree);
  }, [data?.pageTree]);

  useEffect(() => {
    setSharedPageTree(data || null);
    setSharedTreeData(treeData);
  }, [data, treeData, setSharedPageTree, setSharedTreeData]);

  return (
    <>
      <SkipToMain />
      <AppShell
      header={{ height: shellHeaderHeight(announcement.visible) }}
      {...(data?.pageTree?.length > 1 && {
        navbar: {
          width: SIDEBAR_WIDTH,
          breakpoint: NAVBAR_BREAKPOINT,
          collapsed: {
            mobile: !mobileOpened,
            desktop: !desktopOpened,
          },
        },
      })}
      aside={{
        width: ASIDE_WIDTH,
        breakpoint: NAVBAR_BREAKPOINT,
        collapsed: {
          mobile: !mobileTocOpened,
          desktop: !tocOpened,
        },
      }}
      padding="md"
    >
      <AppShell.Header>
        <AnnouncementBanner state={announcement} />
        <Box h={HEADER_HEIGHT}>
        <Group wrap="nowrap" justify="space-between" py="sm" px="xl">
          <Group wrap="nowrap">
            {data?.pageTree?.length > 1 && (
              <>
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
                  <SidebarToggle
                    aria-label={t("Sidebar toggle")}
                    opened={desktopOpened}
                    onClick={toggleDesktop}
                    visibleFrom="sm"
                    size="sm"
                  />
                </Tooltip>
              </>
            )}
          </Group>

          {shareId && (
            <Group visibleFrom="sm">
              <SearchControl onClick={shareSearchSpotlight.open} />
            </Group>
          )}

          <Group wrap="nowrap">
            <>
              {shareId && (
                <Group hiddenFrom="sm">
                  <SearchMobileControl onSearch={shareSearchSpotlight.open} />
                </Group>
              )}

              <Tooltip label={t("Table of contents")} withArrow>
                <ActionIcon
                  variant="default"
                  style={{ border: "none" }}
                  onClick={toggleTocMobile}
                  hiddenFrom="sm"
                  size="sm"
                  aria-label={t("Table of contents")}
                >
                  <IconList size={20} stroke={2} />
                </ActionIcon>
              </Tooltip>

              <Tooltip label={t("Table of contents")} withArrow>
                <ActionIcon
                  variant="default"
                  style={{ border: "none" }}
                  aria-label={t("Table of contents")}
                  onClick={toggleToc}
                  visibleFrom="sm"
                  size="sm"
                >
                  <IconList size={20} stroke={2} />
                </ActionIcon>
              </Tooltip>

              <Tooltip label={t("Full width")} withArrow>
                <ActionIcon
                  variant={fullWidth ? "light" : "default"}
                  style={fullWidth ? undefined : { border: "none" }}
                  aria-label={t("Full width")}
                  aria-pressed={fullWidth}
                  onClick={() => setFullWidth((v) => !v)}
                  visibleFrom="sm"
                  size="sm"
                >
                  <IconArrowsHorizontal size={20} stroke={2} />
                </ActionIcon>
              </Tooltip>
            </>

            <ThemeToggle />

            {/* Anonymous readers get a Log in / Sign up entry; hidden for a signed-in reader
                (best-effort — the share shell renders outside UserProvider). */}
            {!currentUser?.user && <PublicAuthButtons />}
          </Group>
        </Group>
        </Box>
      </AppShell.Header>

      {data?.pageTree?.length > 1 && (
        <AppShell.Navbar p="md" className={classes.navbar}>
          <MemoizedSharedTree sharedPageTree={data} />
        </AppShell.Navbar>
      )}

      <AppShell.Main id={MAIN_CONTENT_ID} tabIndex={-1}>
        {/* CCC (wiki-v2 #973): the AGPL §13 source offer, for every reader and never gated on `data`. The scope
            keeps a nested Error404 from adding a second link. The content box is at least one first screen tall, so
            the footer starts at the fold and does not jump when the page arrives (no layout shift). The footer
            stays inside <main>: a sibling of AppShell.Main would land in AppShell's grid beside the navbar and aside. */}
        <Box mih={SHARE_CONTENT_MIN_HEIGHT}>
          <SourceOfferScope>{children}</SourceOfferScope>
        </Box>
        <SourceCodeFooter pb={SHARE_BRANDING_CLEARANCE} />

        {data && shareId && !(data.features?.length > 0) && <ShareBranding />}
      </AppShell.Main>

      <AppShell.Aside
        p="md"
        withBorder={mobileTocOpened}
        className={classes.aside}
      >
        <ScrollArea style={{ height: "80vh" }} scrollbarSize={5} type="scroll">
          <div style={{ paddingBottom: "50px" }}>
            {readOnlyEditor && (
              <TableOfContents isShare={true} editor={readOnlyEditor} />
            )}
          </div>
        </ScrollArea>
      </AppShell.Aside>

      <ShareSearchSpotlight shareId={shareId} />
    </AppShell>
    </>
  );
}
