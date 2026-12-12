import { useEffect, useMemo, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { usePageQuery } from "@/features/page/queries/page-query";
import { getPageById } from "@/features/page/services/page-service";
import type { IPage } from "@/features/page/types/page.types";

/** How long the demoted notice waits for the page read before it shows anyway (the read has no timeout of its own). */
export const DEMOTED_PAGE_CHECK_MS = 3_000;

/**
 * CCC fork addition (wiki-v2 #536): whether `CollabPageNotices` shows "Your access changed" for a demoted editor
 * (`collab-access.ts`, `demoted`). The server also authenticates a page in the trash read-only, so a demotion can mean
 * the page was trashed, which the deleted-page banner explains. The notice never shows while the page query (the
 * banner's own signal) says the page is in the trash. Another user's trash does not reach this browser's page query,
 * so each demotion reads the page once: a trashed answer is stamped into the cached page (as the trash mutation does),
 * which shows the banner. The notice waits for that read, at most DEMOTED_PAGE_CHECK_MS; a failed read shows it.
 */
export function useDemotedNoticeShown(
  demoted: boolean,
  slugId: string | undefined,
): boolean {
  const queryClient = useQueryClient();
  const { data: page } = usePageQuery({ pageId: slugId });
  const trashed = !!page?.deletedAt;
  // One token per demotion: a later demotion is checked afresh, and nothing is reset synchronously in the effect.
  const demotion = useMemo(() => (demoted ? {} : null), [demoted]);
  const [checkedFor, setCheckedFor] = useState<object | null>(null);

  useEffect(() => {
    if (!demotion || !slugId || trashed) return;
    let current = true;
    const settle = () => {
      if (current) setCheckedFor(demotion);
    };
    const timer = setTimeout(settle, DEMOTED_PAGE_CHECK_MS);
    getPageById({ pageId: slugId })
      .then((fresh) => {
        if (current && fresh?.deletedAt) markTrashed(queryClient, slugId, fresh);
      })
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timer);
        settle();
      });
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [demotion, slugId, trashed, queryClient]);

  if (!demotion || trashed) return false;
  return checkedFor === demotion || !slugId;
}

function markTrashed(queryClient: QueryClient, slugId: string, fresh: IPage) {
  for (const key of new Set([slugId, fresh.id, fresh.slugId])) {
    const cached = queryClient.getQueryData<IPage>(["pages", key]);
    if (cached) {
      queryClient.setQueryData(["pages", key], {
        ...cached,
        deletedAt: fresh.deletedAt,
      });
    }
  }
}
