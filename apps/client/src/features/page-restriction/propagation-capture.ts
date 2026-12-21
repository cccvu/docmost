import type { AxiosRequestConfig } from "axios";
import api from "@/lib/api-client";

/**
 * Request config whose response transform, appended after axios's defaults (the api client resolves to the body
 * only), hands a 2xx's `Authz-Propagation` header and its body to `seen`. An error response's header is never read.
 */
export function propagationCapture(
  seen: (propagation: string | null, data: unknown) => void,
): AxiosRequestConfig {
  const defaults = api.defaults?.transformResponse;
  const capture = (data: unknown, headers?: unknown, status?: number) => {
    if (typeof status === "number" && status >= 200 && status < 300) {
      const h = headers as { get?: (name: string) => unknown; [name: string]: unknown } | undefined;
      const raw = typeof h?.get === "function" ? h.get("authz-propagation") : h?.["authz-propagation"];
      seen(typeof raw === "string" ? raw : null, data);
    }
    return data;
  };
  return {
    transformResponse: [...(Array.isArray(defaults) ? defaults : defaults ? [defaults] : []), capture],
  };
}
