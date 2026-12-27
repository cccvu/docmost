import type { AxiosRequestConfig } from "axios";
import api from "@/lib/api-client";
import type { IPagination } from "@/lib/types";
import type { AclWriteResult } from "@/ee/page-permission/services/page-permission-service";
import { propagationCapture } from "@/features/page-restriction/propagation-capture";

// NOT upstream Docmost code. #1180: a person's own AI agent access to a restricted page, and the admin veto.
// Each call site keeps its literal route, so route scans can read it.

/** `applicable` is false for every reason the person's own control does not exist here. */
export type AgentAccessInfo = {
  applicable: boolean;
  optedIn: boolean;
  vetoed: boolean;
  canManageVeto: boolean;
};

export type AgentAccessMember = {
  userId: string;
  name: string;
  avatarUrl: string | null;
};

async function agentWrite(
  post: (config: AxiosRequestConfig) => Promise<unknown>,
): Promise<AclWriteResult> {
  let propagation: string | null = null;
  await post(propagationCapture((value) => (propagation = value)));
  return { propagation };
}

export async function getAgentAccessInfo(
  pageId: string,
): Promise<AgentAccessInfo> {
  const req = await api.post<AgentAccessInfo>("/pages/agent-access/info", {
    pageId,
  });
  return req.data;
}

export async function getAgentAccessList(
  pageId: string,
  cursor?: string,
): Promise<IPagination<AgentAccessMember>> {
  const req = await api.post<IPagination<AgentAccessMember>>(
    "/pages/agent-access/list",
    {
      pageId,
      ...(cursor && { cursor }),
    },
  );
  return req.data;
}

export function enableAgentAccess(pageId: string): Promise<AclWriteResult> {
  return agentWrite((config) =>
    api.post("/pages/agent-access/enable", { pageId }, config),
  );
}

export function disableAgentAccess(pageId: string): Promise<AclWriteResult> {
  return agentWrite((config) =>
    api.post("/pages/agent-access/disable", { pageId }, config),
  );
}

export function setAgentVeto(pageId: string): Promise<AclWriteResult> {
  return agentWrite((config) =>
    api.post("/pages/agent-veto/set", { pageId }, config),
  );
}

export function clearAgentVeto(pageId: string): Promise<AclWriteResult> {
  return agentWrite((config) =>
    api.post("/pages/agent-veto/clear", { pageId }, config),
  );
}
