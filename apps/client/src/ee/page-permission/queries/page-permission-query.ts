import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  UseQueryResult,
} from "@tanstack/react-query";
import {
  IAddPagePermission,
  IPageRestrictionInfo,
  IRemovePagePermission,
  IUpdatePagePermissionRole,
} from "@/ee/page-permission/types/page-permission.types";
import {
  AclWriteResult,
  addPagePermission,
  getPagePermissions,
  getPageRestrictionInfo,
  removePagePermission,
  restrictPage,
  unrestrictPage,
  updatePagePermissionRole,
} from "@/ee/page-permission/services/page-permission-service";
import { IPage } from "@/features/page/types/page.types";
import { useTranslation } from "react-i18next";
import {
  aclWriteOutcomeMessage,
  showAclWriteNotice,
} from "@/features/page-restriction/page-restriction-ux";

export function usePageRestrictionInfoQuery(
  pageId: string | undefined,
): UseQueryResult<IPageRestrictionInfo, Error> {
  return useQuery({
    queryKey: ["page-restriction-info", pageId],
    queryFn: () => getPageRestrictionInfo(pageId),
    enabled: !!pageId,
    // CCC #1172: the read decides which access options are disabled, and it changes with writes to OTHER pages (a
    // child's restrict clears the parent's sub-page blocker; a parent's lift clears the child's). It is enabled only
    // while the dialog is open and is cheap, so it is never served from cache: every open re-reads it.
    staleTime: 0,
    refetchOnMount: true,
  });
}

export function usePagePermissionsQuery(pageId: string) {
  return useInfiniteQuery({
    queryKey: ["page-permissions", pageId],
    queryFn: ({ pageParam }) => getPagePermissions(pageId, pageParam),
    enabled: !!pageId,
    //gcTime: 5000,
    // CCC #1172: the list is unmounted while the page is open, so an access write invalidates it inactive; the app's
    // default refetchOnMount=false would then show the stale read on the next restrict. A stale list re-reads on mount.
    refetchOnMount: true,
    placeholderData: keepPreviousData,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) =>
      lastPage.meta.hasNextPage ? lastPage.meta.nextCursor : undefined,
  });
}

// CCC #1172: after any access write, settled or not, re-read what the server now says instead of guessing it: the
// page (its restricted badge, under both its id and slug keys), its access list, its breadcrumbs, and EVERY page's
// restriction info (a write changes its parent's and children's blockers too). The toast comes from the mutation
// only (aclWriteOutcomeMessage); callers catch the rejection silently.
function invalidatePageAccess(
  queryClient: ReturnType<typeof useQueryClient>,
  pageId: string,
) {
  queryClient.invalidateQueries({
    predicate: (query) =>
      query.queryKey[0] === "pages" &&
      (query.queryKey[1] === pageId ||
        (query.state.data as IPage | undefined)?.id === pageId),
  });
  queryClient.invalidateQueries({ queryKey: ["page-restriction-info"] });
  queryClient.invalidateQueries({ queryKey: ["page-permissions", pageId] });
  queryClient.invalidateQueries({ queryKey: ["breadcrumbs", pageId] });
}

function useAclWriteMutation<TVariables>(
  mutationFn: (variables: TVariables) => Promise<AclWriteResult>,
  pageIdOf: (variables: TVariables) => string,
  fallback: string,
) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();

  return useMutation<AclWriteResult, Error, TVariables>({
    mutationFn,
    onSuccess: (result) => {
      showAclWriteNotice(
        aclWriteOutcomeMessage({ ok: true, propagation: result?.propagation }, t, t(fallback)),
      );
    },
    onError: (error) => {
      showAclWriteNotice(aclWriteOutcomeMessage({ ok: false, error }, t, t(fallback)));
    },
    onSettled: (_data, _error, variables) => {
      invalidatePageAccess(queryClient, pageIdOf(variables));
    },
  });
}

export function useRestrictPageMutation() {
  return useAclWriteMutation<string>(
    (pageId) => restrictPage(pageId),
    (pageId) => pageId,
    "Failed to restrict page",
  );
}

export function useUnrestrictPageMutation() {
  return useAclWriteMutation<string>(
    (pageId) => unrestrictPage(pageId),
    (pageId) => pageId,
    "Failed to remove page restriction",
  );
}

export function useAddPagePermissionMutation() {
  return useAclWriteMutation<IAddPagePermission>(
    (data) => addPagePermission(data),
    (data) => data.pageId,
    "Failed to add permission",
  );
}

export function useRemovePagePermissionMutation() {
  return useAclWriteMutation<IRemovePagePermission>(
    (data) => removePagePermission(data),
    (data) => data.pageId,
    "Failed to remove permission",
  );
}

export function useUpdatePagePermissionRoleMutation() {
  return useAclWriteMutation<IUpdatePagePermissionRole>(
    (data) => updatePagePermissionRole(data),
    (data) => data.pageId,
    "Failed to update permission",
  );
}
