import { type ReactNode } from "react";
import { Anchor, Box, Flex, Menu, VisuallyHidden } from "@mantine/core";
import { IconCode, IconExternalLink } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { SOURCE_CODE_URL } from "../source-offer.ts";
import { SourceOfferScopeContext } from "../source-offer-scope.ts";
import { HEADER_HEIGHT } from "@/features/layout/layout-tokens.ts";

/**
 * The footer's bar height (px): one header-bar height, so the page is framed alike top and bottom. Fixed, so a shell
 * can reserve exactly this much of the first screen for it (`PublicShell` does, on the short sign-in pages).
 */
export const SOURCE_CODE_FOOTER_HEIGHT = HEADER_HEIGHT;

/**
 * The AGPL-3.0 §13 Corresponding Source offer (wiki-v2 #973), one label ("Source code") and one target
 * (`SOURCE_CODE_URL`) on every surface. It opens in a new tab, so the accessible name says so (WCAG G201); the
 * space settings' Admin Console links share the same hidden note.
 */
export function OpensInNewTab() {
  const { t } = useTranslation();
  return <VisuallyHidden> {t("(opens in a new tab)")}</VisuallyHidden>;
}

/** The inline link: normal link colour and the theme's persistent underline, never dimmed. */
export function SourceCodeLink() {
  const { t } = useTranslation();
  return (
    <Anchor
      href={SOURCE_CODE_URL}
      target="_blank"
      rel="noopener noreferrer"
      size="sm"
    >
      {t("Source code")}
      <OpensInNewTab />
    </Anchor>
  );
}

/**
 * A one-line page footer holding the link, centred in a bar `SOURCE_CODE_FOOTER_HEIGHT` tall. Outside `<main>` it is a
 * `contentinfo` landmark. `pb` adds room below the bar for fixed chrome at the bottom of the viewport (the shared
 * page's brand pill).
 */
export function SourceCodeFooter({ pb }: { pb?: number | string }) {
  return (
    <Box component="footer" pb={pb}>
      <Flex h={SOURCE_CODE_FOOTER_HEIGHT} align="center" justify="center">
        <SourceCodeLink />
      </Flex>
    </Box>
  );
}

/** The account-menu item. A `menuitem` like its siblings, so arrow keys and type-ahead reach it. */
export function SourceCodeMenuItem() {
  const { t } = useTranslation();
  return (
    <Menu.Item
      component="a"
      href={SOURCE_CODE_URL}
      target="_blank"
      rel="noopener noreferrer"
      leftSection={<IconCode size={16} />}
      rightSection={<IconExternalLink size={14} aria-hidden />}
    >
      {t("Source code")}
      <OpensInNewTab />
    </Menu.Item>
  );
}

/** Marks a subtree whose shell already renders the offer, so a nested page does not add a second one. */
export function SourceOfferScope({ children }: { children: ReactNode }) {
  return (
    <SourceOfferScopeContext.Provider value={true}>
      {children}
    </SourceOfferScopeContext.Provider>
  );
}
