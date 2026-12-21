import type { AxiosRequestConfig } from "axios";
import api from "@/lib/api-client";
import { IPagination } from "@/lib/types";
import {
  IAddPagePermission,
  IPagePermissionMember,
  IPageRestrictionInfo,
  IRemovePagePermission,
  IUpdatePagePermissionRole,
} from "@/ee/page-permission/types/page-permission.types";
import { propagationCapture } from "@/features/page-restriction/propagation-capture";

// CCC #1172: an access write reports `Authz-Propagation` (`pending`: committed, not yet enforced everywhere). The api
// client resolves to the body only, so the header is read in a response transform appended after the defaults.
// Each call site keeps its literal route, so route scans can read it.
export type AclWriteResult = { propagation: string | null };

async function aclWrite(post: (config: AxiosRequestConfig) => Promise<unknown>): Promise<AclWriteResult> {
  let propagation: string | null = null;
  await post(propagationCapture((value) => (propagation = value)));
  return { propagation };
}

export async function restrictPage(pageId: string): Promise<AclWriteResult> {
  return aclWrite((config) => api.post("/pages/restrict", { pageId }, config));
}

export async function addPagePermission(
  data: IAddPagePermission,
): Promise<AclWriteResult> {
  return aclWrite((config) => api.post("/pages/add-permission", data, config));
}

export async function removePagePermission(
  data: IRemovePagePermission,
): Promise<AclWriteResult> {
  return aclWrite((config) => api.post("/pages/remove-permission", data, config));
}

export async function updatePagePermissionRole(
  data: IUpdatePagePermissionRole,
): Promise<AclWriteResult> {
  return aclWrite((config) => api.post("/pages/update-permission", data, config));
}

export async function unrestrictPage(pageId: string): Promise<AclWriteResult> {
  return aclWrite((config) => api.post("/pages/remove-restriction", { pageId }, config));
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
