import api from "@/lib/api-client";
import { IPagination } from "@/lib/types";
import {
  IAddPagePermission,
  IPagePermissionMember,
  IPageRestrictionInfo,
  IRemovePagePermission,
  IUpdatePagePermissionRole,
} from "@/ee/page-permission/types/page-permission.types";

// CCC #1172: an access write reports `Authz-Propagation` (`pending`: committed, not yet enforced everywhere). The api
// client resolves to the body only, so the header is read in a response transform appended after the defaults.
export type AclWriteResult = { propagation: string | null };

async function aclWrite(url: string, body: object): Promise<AclWriteResult> {
  let propagation: string | null = null;
  const defaults = api.defaults?.transformResponse;
  const capture = (data: unknown, headers?: unknown, status?: number) => {
    if (typeof status === "number" && status >= 200 && status < 300) {
      const h = headers as { get?: (name: string) => unknown; [name: string]: unknown } | undefined;
      const raw = typeof h?.get === "function" ? h.get("authz-propagation") : h?.["authz-propagation"];
      propagation = typeof raw === "string" ? raw : null;
    }
    return data;
  };
  await api.post(url, body, {
    transformResponse: [...(Array.isArray(defaults) ? defaults : defaults ? [defaults] : []), capture],
  });
  return { propagation };
}

export async function restrictPage(pageId: string): Promise<AclWriteResult> {
  return aclWrite("/pages/restrict", { pageId });
}

export async function addPagePermission(
  data: IAddPagePermission,
): Promise<AclWriteResult> {
  return aclWrite("/pages/add-permission", data);
}

export async function removePagePermission(
  data: IRemovePagePermission,
): Promise<AclWriteResult> {
  return aclWrite("/pages/remove-permission", data);
}

export async function updatePagePermissionRole(
  data: IUpdatePagePermissionRole,
): Promise<AclWriteResult> {
  return aclWrite("/pages/update-permission", data);
}

export async function unrestrictPage(pageId: string): Promise<AclWriteResult> {
  return aclWrite("/pages/remove-restriction", { pageId });
}

export async function getPagePermissions(
  pageId: string,
  cursor?: string,
): Promise<IPagination<IPagePermissionMember>> {
  const req = await api.post<IPagination<IPagePermissionMember>>(
    "/pages/permissions",
    { pageId, ...(cursor && { cursor }) },
  );
  return req.data;
}

export async function getPageRestrictionInfo(
  pageId: string,
): Promise<IPageRestrictionInfo> {
  const req = await api.post<IPageRestrictionInfo>("/pages/permission-info", {
    pageId,
  });
  return req.data;
}
