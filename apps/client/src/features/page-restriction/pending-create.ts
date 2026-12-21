import type { AxiosRequestConfig } from "axios";
import api from "@/lib/api-client";
import { errorStatus, type Translate } from "@/features/request-errors/request-error";
import { queryRetryDelay, shouldRetryQuery } from "@/features/request-errors/query-client";
import { aclWriteOutcomeMessage, showAclWriteNotice } from "./page-restriction-ux";

// wiki-v2 #625 — NOT upstream Docmost code. A page created in a restricted section can be answered
// `200 Authz-Propagation: pending`: committed, but its access not yet in place everywhere, so the creator's first read
// of it may be refused for a moment. This client remembers the pages it created that way, briefly, and only their
// read retries a 403, on a short bounded backoff; any other page's 403 stays final at once.

/** How long a pending create keeps its read retrying a 403. */
export const PENDING_CREATE_TTL_MS = 30_000;
/** The waits before each retry of a pending create's read; their count is the retry bound. */
export const PENDING_CREATE_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000];

// Page id and slug id → expiry on the performance.now() clock (a wall-clock jump must not stretch or cut it).
const pendingCreates = new Map<string, number>();

export function recordPendingCreate(page: { id?: unknown; slugId?: unknown } | null | undefined): void {
  const expiry = performance.now() + PENDING_CREATE_TTL_MS;
  for (const key of [page?.id, page?.slugId]) {
    if (typeof key === "string" && key) pendingCreates.set(key, expiry);
  }
}

export function isPendingCreate(key: string | null | undefined): boolean {
  if (!key) return false;
  const expiry = pendingCreates.get(key);
  if (expiry === undefined) return false;
  if (performance.now() < expiry) return true;
  pendingCreates.delete(key);
  return false;
}

/** Test seam. */
export function clearPendingCreates(): void {
  pendingCreates.clear();
}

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

/** Request config for `POST /pages/create`: records a create answered `pending`. The body is `{ data: page }`. */
export const pendingCreateCapture = (): AxiosRequestConfig =>
  propagationCapture((propagation, data) => {
    if (propagation === "pending") {
      recordPendingCreate((data as { data?: { id?: unknown; slugId?: unknown } } | null)?.data);
    }
  });

/** After a create: a pending one says it may take a moment, as every access write does. */
export function notifyIfPendingCreate(page: { id?: string } | null | undefined, t: Translate): void {
  if (isPendingCreate(page?.id)) {
    showAclWriteNotice(aclWriteOutcomeMessage({ ok: true, propagation: "pending" }, t, ""));
  }
}

/**
 * Retry options for a page read keyed by `pageKey` (id or slug id): a 403 is retried on the bounded backoff only while
 * this client's own create of that page is pending; everything else keeps the app's default retry.
 */
export function pendingCreateRetry(pageKey: string | null | undefined) {
  const waiting = (failureCount: number, error: Error) =>
    failureCount < PENDING_CREATE_RETRY_DELAYS_MS.length &&
    errorStatus(error) === 403 &&
    isPendingCreate(pageKey);
  return {
    retry: (failureCount: number, error: Error) =>
      waiting(failureCount, error) || shouldRetryQuery(failureCount, error),
    retryDelay: (failureCount: number, error: Error) =>
      waiting(failureCount, error)
        ? PENDING_CREATE_RETRY_DELAYS_MS[failureCount]
        : queryRetryDelay(failureCount, error),
  };
}
