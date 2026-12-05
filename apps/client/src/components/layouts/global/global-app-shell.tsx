import { AppShell, Box, Container, useMantineTheme } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import SettingsSidebar from "@/components/settings/settings-sidebar.tsx";
import { useAtom } from "jotai";
import {
  asideStateAtom,
  clampSidebarWidth,
  desktopSidebarAtom,
  mobileSidebarAtom,
  sidebarWidthAtom,
} from "@/components/layouts/global/hooks/atoms/sidebar-atom.ts";
import { SpaceSidebar } from "@/features/space/components/sidebar/space-sidebar.tsx";
import AiChatSidebar from "@/ee/ai-chat/components/ai-chat-sidebar.tsx";
import { AppHeader } from "@/components/layouts/global/app-header.tsx";
import Aside from "@/components/layouts/global/aside.tsx";
import classes from "./app-shell.module.css";
import { useTrialEndAction } from "@/ee/hooks/use-trial-end-action.tsx";
import { useToggleSidebar } from "@/components/layouts/global/hooks/hooks/use-toggle-sidebar.ts";
import GlobalSidebar from "@/components/layouts/global/global-sidebar.tsx";
import { getSidebarCollapseState } from "@/components/layouts/global/sidebar-collapse.ts";
import { ASIDE_PANEL_ID } from "@/hooks/use-toggle-aside.tsx";
import { MAIN_CONTENT_ID, SkipToMain } from "@/components/ui/skip-to-main.tsx";
import {
  ASIDE_WIDTH,
  HEADER_HEIGHT,
  NAVBAR_BREAKPOINT,
  RAIL_WIDTH,
  SIDEBAR_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
} from "@/features/layout/layout-tokens.ts";
import { AnnouncementBanner } from "@/features/announcements/announcement-banner.tsx";
import {
  shellHeaderHeight,
  useAnnouncement,
} from "@/features/announcements/use-announcement.ts";

export default function GlobalAppShell({
  children,
}: {
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  useTrialEndAction();
  const [mobileOpened] = useAtom(mobileSidebarAtom);
  const toggleMobile = useToggleSidebar(mobileSidebarAtom);
  const [desktopOpened] = useAtom(desktopSidebarAtom);
  const [{ isAsideOpen, tab: asideTab }] = useAtom(asideStateAtom);
  // CCC (wiki-v2 #939): the site announcement strip sits above the header row and adds its height.
  const announcement = useAnnouncement();

  // CCC (issue: UI polish): user-resizable navbar. The width is a single persisted value
  // applied to EVERY sidebar (below), and shared same-origin with the console. The atom
  // clamps to [MIN, MAX] on write, so the drag handler can pass the raw pointer position.
  const [sidebarWidth, setSidebarWidth] = useAtom(sidebarWidthAtom);
  const [isResizing, setIsResizing] = useState(false);
  // Transient width during a drag: tracked in local state and committed to the persisted (localStorage-
  // backed) atom ONCE on mouseup, so a drag is not a synchronous localStorage write + full navbar re-render
  // on every mousemove.
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const navbarRef = useRef<HTMLDivElement>(null);
  const navbarLeftRef = useRef(0);
  const liveWidthRef = useRef(sidebarWidth);
  // What the shell renders: the live drag value while resizing, else the persisted width.
  const displayWidth = dragWidth ?? sidebarWidth;

  const startResizing = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      // Capture the navbar's left edge ONCE — invariant during the drag (avoids a forced reflow from
      // getBoundingClientRect() every mousemove).
      navbarLeftRef.current = navbarRef.current?.getBoundingClientRect().left ?? 0;
      liveWidthRef.current = sidebarWidth;
      setDragWidth(sidebarWidth);
      setIsResizing(true);
    },
    [sidebarWidth],
  );

  useEffect(() => {
    if (!isResizing) return;
    const handleMove = (e: MouseEvent) => {
      const w = clampSidebarWidth(e.clientX - navbarLeftRef.current);
      liveWidthRef.current = w;
      setDragWidth(w); // transient only — not persisted mid-drag
    };
    const stop = () => {
      setIsResizing(false);
      setSidebarWidth(liveWidthRef.current); // the single persisted write, on release
      setDragWidth(null);
    };
    // Suppress text selection / show the resize cursor for the whole document while dragging.
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", stop);
    return () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", stop);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [isResizing, setSidebarWidth]);

  const location = useLocation();
  const isSettingsRoute = location.pathname.startsWith("/settings");
  const isSpaceRoute = location.pathname.startsWith("/s/");
  const isAiRoute = location.pathname.startsWith("/ai");
  const isPageRoute = location.pathname.includes("/p/");
  // CCC: the rail-vs-hide decision is a pure, unit-tested helper (sidebar-collapse.ts)
  // so it can't silently regress. EVERY navbar sidebar (home, settings, the space
  // page-tree, AI chat) rails to RAIL_WIDTH when the desktop toggle is off — none
  // hide, so nothing slides off-screen (#1/#2). `railsWhenCollapsed` drives both the
  // navbar width and the collapsed.desktop decision below; each sidebar hides the
  // sections that can't reduce to an icon (tree/history) via its own `railHidden`.
  // CCC (wiki-v2 #125): the sidebars' `collapsed` (rail tooltips) is the rail as displayed, so the mobile overlay
  // never repeats its visible labels. Read synchronously, desktop by default, so the desktop rail never starts off.
  const theme = useMantineTheme();
  const isDesktopViewport =
    useMediaQuery(
      `(min-width: ${theme.breakpoints[NAVBAR_BREAKPOINT]})`,
      true,
      { getInitialValueInEffect: false },
    ) ?? true;
  const { showGlobalSidebar, railsWhenCollapsed, isRail, railActive } =
    getSidebarCollapseState(
      { isSpaceRoute, isSettingsRoute, isAiRoute },
      desktopOpened,
      isDesktopViewport,
    );

  return (
    <>
      <SkipToMain />
      {/* CCC: header height (HEADER_HEIGHT) gives the brand lockup room to
          breathe. Keep in sync with the coupled `.aside` margin-top in
          app-shell.module.css. */}
      <AppShell
      header={{ height: shellHeaderHeight(announcement.visible) }}
      navbar={{
        // CCC: on desktop (sm+) EVERY sidebar becomes a RAIL_WIDTH icon rail when
        // "collapsed" rather than hiding, and otherwise expands to the SAME
        // user-resizable `sidebarWidth` on every route (home / space page-tree /
        // settings / AI) — one global width, so the panel reads identically wherever
        // you are (resolves the per-view mismatch that had resize removed).
        // Below the breakpoint the navbar is the full-width mobile OVERLAY
        // (SIDEBAR_WIDTH): the rail styles are gated to sm+ in each sidebar's
        // module.css, and `isRail` persists via localStorage, so keep `base` fixed on
        // EVERY route — the mobile overlay must never inherit the desktop rail OR the
        // resized width.
        width: {
          base: SIDEBAR_WIDTH,
          sm: isRail ? RAIL_WIDTH : displayWidth,
        },
        breakpoint: NAVBAR_BREAKPOINT,
        collapsed: {
          mobile: !mobileOpened,
          // Every navbar sidebar rails (never fully hides) on desktop, so the
          // navbar never slides off-screen; `isRail` (below) controls the width.
          desktop: railsWhenCollapsed ? false : !desktopOpened,
        },
      }}
      aside={
        isPageRoute && {
          width: ASIDE_WIDTH,
          breakpoint: NAVBAR_BREAKPOINT,
          collapsed: { mobile: !isAsideOpen, desktop: !isAsideOpen },
        }
      }
      padding="md"
    >
      <AppShell.Header className={classes.header}>
        <AnnouncementBanner state={announcement} />
        <Box h={HEADER_HEIGHT} px="md">
          <AppHeader />
        </Box>
      </AppShell.Header>
      <AppShell.Navbar
        ref={navbarRef}
        // When expanded (non-rail), reserve a small right gutter so the sidebar's scrollbar and the
        // row action menus sit clear of the absolutely-positioned resize handle at the navbar's right
        // edge (the handle stays at the edge; only the content insets). No gutter when railed.
        className={`${classes.navbar}${!isRail ? ` ${classes.navbarResizable}` : ""}`}
        withBorder={false}
        aria-label={
          isSpaceRoute
            ? t("Space navigation")
            : isSettingsRoute
              ? t("Settings navigation")
              : isAiRoute
                ? t("AI navigation")
                : t("Main navigation")
        }
      >
        {isSpaceRoute && <SpaceSidebar collapsed={railActive} />}
        {isSettingsRoute && <SettingsSidebar collapsed={railActive} />}
        {isAiRoute && <AiChatSidebar collapsed={railActive} />}
        {showGlobalSidebar && <GlobalSidebar collapsed={railActive} />}

        {/* CCC (issue: UI polish): drag to resize; keyboard-operable (arrows). Desktop +
            non-rail only — hidden below the breakpoint via CSS so the mobile overlay is
            never resizable. `role="separator"` + aria-value* expose it to assistive tech. */}
        {!isRail && (
          <div
            className={classes.resizeHandle}
            onMouseDown={startResizing}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                setSidebarWidth(sidebarWidth - 16);
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                setSidebarWidth(sidebarWidth + 16);
              }
            }}
            role="separator"
            aria-orientation="vertical"
            aria-label={t("Resize sidebar")}
            aria-valuenow={displayWidth}
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={SIDEBAR_MAX_WIDTH}
            tabIndex={0}
          />
        )}
      </AppShell.Navbar>
      <AppShell.Main id={MAIN_CONTENT_ID} tabIndex={-1}>
        {isSettingsRoute ? (
          <Container size={900} pb={80}>
            {children}
          </Container>
        ) : (
          children
        )}
      </AppShell.Main>

      {isPageRoute && (
        <AppShell.Aside
          id={ASIDE_PANEL_ID}
          tabIndex={-1}
          className={classes.aside}
          p="md"
          withBorder={false}
          aria-label={
            asideTab === "comments"
              ? t("Comments")
              : asideTab === "toc"
                ? t("Table of contents")
                : asideTab === "chat"
                  ? t("AI Chat")
                  : asideTab === "details"
                    ? t("Details")
                    : undefined
          }
        >
          <Aside />
        </AppShell.Aside>
      )}
    </AppShell>
    </>
  );
}
