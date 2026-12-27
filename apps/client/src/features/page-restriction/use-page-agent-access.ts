import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { AclWriteResult } from "@/ee/page-permission/services/page-permission-service";
import { usePageRestrictionsAvailable } from "@/features/feature-availability/feature-gate";
import {
  AgentAccessInfo,
  clearAgentVeto,
  disableAgentAccess,
  enableAgentAccess,
  getAgentAccessInfo,
  getAgentAccessList,
  setAgentVeto,
} from "@/features/page-restriction/agent-access-service";
import {
  aclWriteOutcomeMessage,
  showAclWriteNotice,
} from "@/features/page-restriction/page-restriction-ux";
import { errorStatus } from "@/features/request-errors/request-error";

// NOT upstream Docmost code. #1180.

// Both keys sit under the Access tab's own prefixes, so every access write there re-reads them too.
const infoKey = (pageId: string | undefined) => [
  "page-restriction-info",
  pageId,
  "agent-access",
];
const listKey = (pageId: string) => [
  "page-permissions",
  pageId,
  "agent-access",
];

export type PageAgentAccessState = {
  pageId: string | undefined;
  /** Whether the Access tab is offered for the person's own control. */
  showTab: boolean;
  /** The server's answer; undefined while it is loading or after a failed read. */
  info: AgentAccessInfo | undefined;
  /** The read failed for a reason other than "no such page for you". */
  failed: boolean;
  loading: boolean;
  retry: () => void;
};

/** @param pageId a restricted page, else undefined. @param enabled the Share dialog is open. */
export function usePageAgentAccess(
  pageId: string | undefined,
  enabled: boolean,
): PageAgentAccessState {
  const available = usePageRestrictionsAvailable();
  const id = available ? pageId : undefined;
  const query = useQuery({
    queryKey: infoKey(id),
    queryFn: () => getAgentAccessInfo(id),
    enabled: enabled && !!id,
    staleTime: 0,
    refetchOnMount: true,
  });
  const failed = query.isError && errorStatus(query.error) !== 404;
  const info = query.isError ? undefined : query.data;
  const loading = !!id && query.isPending;
  return {
    pageId: id,
    showTab: !!id && (loading || failed || info?.applicable === true),
    info,
    failed,
    loading,
    retry: () => void query.refetch(),
  };
}

export function useAgentAccessList(pageId: string) {
  return useInfiniteQuery({
    queryKey: listKey(pageId),
    queryFn: ({ pageParam }) => getAgentAccessList(pageId, pageParam),
    staleTime: 0,
    refetchOnMount: true,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) =>
      lastPage.meta.hasNextPage ? lastPage.meta.nextCursor : undefined,
  });
}

// Never a guessed value in the cache: the control stays pending until the server's state has been re-read.
function useAgentWrite(
  pageId: string,
  write: (pageId: string) => Promise<AclWriteResult>,
  fallback: string,
) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  return useMutation<AclWriteResult, Error, void>({
    mutationFn: () => write(pageId),
    onSuccess: (result) => {
      showAclWriteNotice(
        aclWriteOutcomeMessage(
          { ok: true, propagation: result?.propagation },
          t,
          t(fallback),
        ),
      );
    },
    onError: (error) => {
      showAclWriteNotice(
        aclWriteOutcomeMessage({ ok: false, error }, t, t(fallback)),
      );
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: infoKey(pageId) }),
        queryClient.invalidateQueries({ queryKey: listKey(pageId) }),
      ]),
  });
}

export const useEnableAgentAccess = (pageId: string) =>
  useAgentWrite(pageId, enableAgentAccess, "Failed to turn on AI agent access");
export const useDisableAgentAccess = (pageId: string) =>
  useAgentWrite(
    pageId,
    disableAgentAccess,
    "Failed to turn off AI agent access",
  );
export const useSetAgentVeto = (pageId: string) =>
  useAgentWrite(pageId, setAgentVeto, "Failed to update AI agent settings");
export const useClearAgentVeto = (pageId: string) =>
  useAgentWrite(pageId, clearAgentVeto, "Failed to update AI agent settings");
