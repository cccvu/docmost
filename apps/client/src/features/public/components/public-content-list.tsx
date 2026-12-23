import {
  Card,
  Container,
  Group,
  SimpleGrid,
  Skeleton,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { usePublicContentQuery } from "@/features/public/queries/public-query.ts";
import { IPublicPage } from "@/features/public/services/public-service.ts";

function pageHref(p: IPublicPage): string {
  return `/share/${p.shareKey}/p/${p.slugId}`;
}

export function PublicContentList() {
  const { t } = useTranslation();
  const { data, isLoading, isError } = usePublicContentQuery();

  // Discovery is an enhancement layered on the hero. Even on error, keep the section wrapper (id="browse"
  // + heading) mounted so the hero's "Browse public content" CTA (an in-page #browse link) still has a
  // target and never dead-clicks; only the inner body degrades to a short message (#29). It never leaks —
  // the endpoint lists only explicitly-public pages. tabIndex={-1} makes it focusable, so following the
  // in-page link moves keyboard focus here, not only the scroll position. scroll-margin-top follows Mantine's
  // `--app-shell-header-offset` (the fixed header, banner strip included) so the heading lands below the header.
  return (
    <Container
      size="lg"
      pb={{ base: 48, sm: 80 }}
      id="browse"
      tabIndex={-1}
      style={{ scrollMarginTop: "var(--app-shell-header-offset, 0px)" }}
    >
      <Stack gap="lg">
        <Title order={2} size="h3">
          {t("Explore public pages")}
        </Title>

        {isError ? (
          <Text c="dimmed">
            {t("We couldn't load public pages right now. Please try again later.")}
          </Text>
        ) : isLoading ? (
          <SimpleGrid cols={{ base: 1, sm: 2, md: 3 }} spacing="md">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} height={110} radius="md" />
            ))}
          </SimpleGrid>
        ) : data && data.items.length > 0 ? (
          <SimpleGrid cols={{ base: 1, sm: 2, md: 3 }} spacing="md">
            {data.items.map((p) => (
              <Card
                key={p.pageId}
                component={Link}
                to={pageHref(p)}
                withBorder
                padding="lg"
                radius="md"
              >
                {/* wiki-v2 #405: a stored page emoji is data only; cards show no page icon. */}
                <Group gap="xs" wrap="nowrap" align="flex-start">
                  <Text fw={600} lineClamp={2}>
                    {p.title || t("Untitled")}
                  </Text>
                </Group>
                {p.spaceName && (
                  <Text size="sm" c="dimmed" mt="xs" lineClamp={1}>
                    {p.spaceName}
                  </Text>
                )}
              </Card>
            ))}
          </SimpleGrid>
        ) : (
          <Text c="dimmed">
            {t("No public pages have been published yet. Check back soon.")}
          </Text>
        )}
      </Stack>
    </Container>
  );
}
