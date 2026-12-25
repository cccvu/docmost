import { isAxiosError } from "axios";
import { getApiErrorMessage } from "@/lib/api-error";

// A rate limit must not read like an outage ("Failed to fetch recent pages", #384). These helpers
// classify a failed request so the query layer can retry the fork's short per-principal limit once and every
// error surface can say what actually happened. Everything here reads the error defensively: a 429 can come
// from the WAF (JSON `{error, message}` + `Retry-After: 60`), the fork's limiter (Nest's `{statusCode,
// message}` + a short `Retry-After`), or a proxy in between (an HTML body, no header).

// The narrow slice of i18next's `t` these helpers call; `TFunction` and a test stub both satisfy it. Two call
// signatures, not one optional `options`: i18next 27's `TFunction` is assignable only to this shape (wiki-v2 #1026).
export type Translate = {
  (key: string): string;
  (key: string, options: Record<string, unknown>): string;
};

// A server message is shown verbatim on a 429, so bound it: it is untrusted text in a toast.
const MAX_SERVER_MESSAGE_CHARS = 200;

export function errorStatus(error: unknown): number | null {
  if (!isAxiosError(error)) return null;
  const status = error.response?.status;
  return typeof status === "number" && Number.isFinite(status) ? status : null;
}

export function isRateLimited(error: unknown): boolean {
  return errorStatus(error) === 429;
}

// A 5xx or no answer at all (offline, DNS, a dropped connection): says nothing about the request's own input, so
// a screen reports it as temporary. A cancelled request is not an outage, as in requestErrorMessage.
export function isUnavailable(error: unknown): boolean {
  if (isAxiosError(error) && !error.response) {
    return error.code !== "ERR_CANCELED";
  }
  return (errorStatus(error) ?? 0) >= 500;
}

// Retry-After as milliseconds, or null. Only positive delta-seconds count: every emitter in front of the wiki
// sends seconds, so an HTTP-date (or anything else) is treated as absent rather than guessed at.
export function retryAfterMs(error: unknown): number | null {
  if (!isAxiosError(error) || !error.response) return null;
  const headers = error.response.headers as
    | { get?: (name: string) => unknown; [name: string]: unknown }
    | undefined;
  if (!headers) return null;
  const raw =
    typeof headers.get === "function"
      ? headers.get("retry-after")
      : headers["retry-after"];
  const text = typeof raw === "number" ? String(raw) : raw;
  if (typeof text !== "string" || !/^\d+$/.test(text.trim())) return null;
  const seconds = Number(text.trim());
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

function clampServerMessage(server: string): string {
  return server.length > MAX_SERVER_MESSAGE_CHARS
    ? `${server.slice(0, MAX_SERVER_MESSAGE_CHARS - 1)}…`
    : server;
}

function rateLimitMessage(error: unknown, t: Translate): string {
  // Only a string `message` is a human sentence (the WAF's is); an array is a validation shape, and an HTML
  // body has no `message` at all. getApiErrorMessage still does the blank-safe read.
  // wiki-v2 #715: and only next to a machine `code` or `error` string (the WAF's `error`, the conversion budget's
  // `code`), as in refusalMessage. Nest's bare `{statusCode, message: "Too many requests"}` would only repeat the
  // toast's title, so it gets the localized wait text below.
  const data: unknown = isAxiosError(error) ? error.response?.data : undefined;
  const body =
    data && typeof data === "object"
      ? (data as { code?: unknown; error?: unknown; message?: unknown })
      : {};
  const explained =
    typeof body.code === "string" || typeof body.error === "string";
  const server =
    explained && typeof body.message === "string"
      ? getApiErrorMessage(error, "").trim()
      : "";
  if (server) return clampServerMessage(server);
  const ms = retryAfterMs(error);
  if (ms === null) {
    return t("Too many requests. Please wait a minute, then try again.");
  }
  return t(
    "Too many requests. Please wait about {{seconds}} seconds, then try again.",
    { seconds: Math.ceil(ms / 1000) },
  );
}

export function requestErrorMessage(
  error: unknown,
  t: Translate,
  fallback: string,
): string {
  if (isRateLimited(error)) return rateLimitMessage(error, t);
  // No response at all: offline, DNS, a dropped connection. A cancelled request is not a failure to report.
  if (isAxiosError(error) && !error.response && error.code !== "ERR_CANCELED") {
    return t("Can't reach the wiki. Check your connection and try again.");
  }
  const status = errorStatus(error);
  return status === null ? fallback : `${fallback} (HTTP ${status})`;
}

// wiki-v2 #556: a refusal the server explains — a 403 or 409 whose JSON body carries a machine `code` next to its
// sentence (the fork's fixed texts, e.g. a restore refused because it would take a page out of its restricted
// section: "nothing was restored") — is shown in the server's words, bounded. Anything else (a bare 403, a 5xx, the
// network) gets requestErrorMessage's answer, so a toast never shows an unexplained server string.
// wiki-v2 #870: a 503 whose JSON body carries a machine `code` (`restore_unconfirmed`, `engine_busy`) is the engine's
// "refused, nothing changed", so it says so in the client's own words. An uncoded 503 can be an unknown outcome
// (the native create's), so it keeps the bare answer.
export function refusalMessage(
  error: unknown,
  t: Translate,
  fallback: string,
): string {
  const status = errorStatus(error);
  if (
    isAxiosError(error) &&
    (status === 403 || status === 409 || status === 503)
  ) {
    const data: unknown = error.response?.data;
    const body =
      data && typeof data === "object"
        ? (data as { code?: unknown; message?: unknown })
        : {};
    if (status === 503) {
      if (typeof body.code === "string") {
        return `${requestErrorMessage(error, t, fallback)}. ${t("Nothing changed. Try again in a moment.")}`;
      }
    } else if (
      typeof body.code === "string" &&
      typeof body.message === "string" &&
      body.message.trim()
    ) {
      return clampServerMessage(body.message.trim());
    }
  }
  return requestErrorMessage(error, t, fallback);
}
