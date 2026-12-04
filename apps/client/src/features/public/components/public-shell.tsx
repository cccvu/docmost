import { type ReactNode } from "react";
import { AppShell, Box, Group, Text } from "@mantine/core";
import { Link } from "react-router-dom";
import { ThemeToggle } from "@/components/theme-toggle.tsx";
import { MAIN_CONTENT_ID, SkipToMain } from "@/components/ui/skip-to-main.tsx";
import { useWorkspacePublicDataQuery } from "@/features/workspace/queries/workspace-query.ts";
import { getAppName } from "@/lib/config.ts";
import { Brand } from "@/features/brand/brand-logo.tsx";
import { PublicAuthButtons } from "./public-auth-buttons.tsx";
import {
  SOURCE_CODE_FOOTER_HEIGHT,
  SourceCodeFooter,
  SourceOfferScope,
} from "./source-code-link.tsx";
import { HEADER_HEIGHT } from "@/features/layout/layout-tokens.ts";
import { AnnouncementBanner } from "@/features/announcements/announcement-banner.tsx";
import {
  shellHeaderHeight,
  useAnnouncement,
} from "@/features/announcements/use-announcement.ts";

/**
 * A lightweight, header-only app shell for the anonymous public surface (front page, sign-in, request-access).
 * Kept separate from ShareShell (which carries share-specific tree/TOC machinery). Brand is pulled
 * from the `@Public` workspace data, falling back to the app name so the header never flashes empty.
 */
export function PublicShell({
  children,
  footer,
}: {
  children: ReactNode;
  // Rendered as a SIBLING of <AppShell.Main> (outside <main>) so a <footer> here is exposed as a
  // `contentinfo` landmark rather than a generic element nested in main (#29). Optional: with none (the
  // sign-in, verify and request-access pages) the shell renders the AGPL §13 source offer footer (#973). A
  // footer passed here replaces it, so it must carry the offer itself (the landing's `PublicFooter` does). Any
  // falsy value (`cond && <X />` with cond false) counts as none passed (wiki-v2 #986).
  footer?: ReactNode;
}) {
  const { data: workspace } = useWorkspacePublicDataQuery();
  const name = workspace?.name || getAppName();
  // wiki-v2 #939: the site announcement strip (the sign-in pages are where a maintenance notice matters most).
  const announcement = useAnnouncement();
  // wiki-v2 #973: no footer passed means the source offer footer renders in its place.
  const usesDefaultFooter = !footer;

  return (
    <>
      <SkipToMain />
      <AppShell header={{ height: shellHeaderHeight(announcement.visible) }} padding="md">
        <AppShell.Header>
          <AnnouncementBanner state={announcement} />
          <Group h={HEADER_HEIGHT} px="md" justify="space-between" wrap="nowrap">
            <Link
              to="/"
              aria-label={name}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                textDecoration: "none",
                color: "inherit",
                minWidth: 0,
              }}
            >
              {/* decorative — the workspace name beside it carries the accessible name.
                  iconHeight matches the main app header's brand mark (38) so the V reads
                  the same size across the authenticated and public surfaces. */}
              <Brand variant="icon" iconHeight={38} />
              <Text size="lg" fw={600} lineClamp={1} style={{ userSelect: "none" }}>
                {name}
              </Text>
            </Link>

            <Group gap="sm" wrap="nowrap">
              <ThemeToggle />
              <PublicAuthButtons />
            </Group>
          </Group>
        </AppShell.Header>

        {/* wiki-v2 #973: AppShell.Main is at least one viewport tall, which pushes a footer below the fold. With the
            default source offer footer, leave its bar's height free so the offer is on the first screen of the short
            sign-in pages. A page that passes its own footer (the landing) keeps the stock layout. */}
        <AppShell.Main
          id={MAIN_CONTENT_ID}
          tabIndex={-1}
          mih={
            usesDefaultFooter
              ? `calc(100dvh - ${SOURCE_CODE_FOOTER_HEIGHT}px)`
              : undefined
          }
        >
          {/* wiki-v2 #986: the offer renders in both footer branches, so a nested Error404 must not add a second. */}
          <SourceOfferScope>{children}</SourceOfferScope>
        </AppShell.Main>
      </AppShell>

      {/* Rendered OUTSIDE <AppShell> (whose grid places its own sections) and outside <main>, so a
          <footer> passed here is exposed as a page-level `contentinfo` landmark (#29). Mirror
          AppShell.Main's horizontal `padding="md"` gutter (the CSS var isn't in scope out here) so the
          footer's content column stays aligned with the content above it on narrow viewports (#29 review).
          With no footer passed, the source offer footer stands in (wiki-v2 #973). */}
      <Box px="md">{usesDefaultFooter ? <SourceCodeFooter /> : footer}</Box>
    </>
  );
}
