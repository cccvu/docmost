import { type ReactNode } from "react";
import { Anchor, Box, Menu, VisuallyHidden } from "@mantine/core";
import { IconCode, IconExternalLink } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { SOURCE_CODE_URL } from "../source-offer.ts";
import { SourceOfferScopeContext } from "../source-offer-scope.ts";

/**
 * The AGPL-3.0 §13 Corresponding Source offer (wiki-v2 #973), one label ("Source code") and one target
 * (`SOURCE_CODE_URL`) on every surface. It opens in a new tab, so the accessible name says so (WCAG G201).
 */
function OpensInNewTab() {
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
 * A one-line page footer holding the link. Outside `<main>` it is a `contentinfo` landmark. `pb` lets a shell add
 * room for fixed chrome at the bottom of the viewport (the shared page's brand pill).
 */
export function SourceCodeFooter({ pb }: { pb?: number | string }) {
  return (
    <Box component="footer" ta="center" pt="lg" pb={pb ?? "lg"}>
      <SourceCodeLink />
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
