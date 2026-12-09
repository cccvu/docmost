/**
 * CCC #649/#1080/#1055: the reason an import toast shows. The engine's refusals and a failed import task's stored
 * message end in a period, and the toast templates add their own ("…: {{reason}}."), which would read "..". This
 * returns the reason without its trailing period.
 *
 * It takes a stored task message (a string) or a request error (`err.response.data.message`, a string or a list).
 * When there is no usable message (no response, an edge's HTML body, an empty message) it falls back by status: a
 * 413 or 422 will fail again unchanged, so it says to split the file; a 429 or 503 is temporary, so it says to try
 * later; anything else gets a generic line. It never returns "undefined" or an empty string.
 */
export const IMPORT_TOO_LARGE_FALLBACK =
  "the file is too large or complex to import; split it into smaller files";
export const IMPORT_BUSY_FALLBACK = "the server is busy; try again later";
export const IMPORT_FAILED_FALLBACK = "the import could not be completed";

const withoutTrailingPeriod = (text: string): string =>
  text.replace(/[.\s]+$/, "").trim();

function messageOf(input: unknown): string {
  if (typeof input === "string") return withoutTrailingPeriod(input);
  const data = (input as { response?: { data?: unknown } } | null)?.response
    ?.data;
  const message =
    data && typeof data === "object"
      ? (data as { message?: unknown }).message
      : undefined;
  if (typeof message === "string") return withoutTrailingPeriod(message);
  if (Array.isArray(message)) {
    const parts = message
      .filter((m): m is string => typeof m === "string" && m.trim() !== "")
      .map((m) => m.trim());
    return withoutTrailingPeriod(parts.join("; "));
  }
  return "";
}

export function importErrorReason(input: unknown): string {
  const message = messageOf(input);
  if (message) return message;
  const status = (input as { response?: { status?: unknown } } | null)?.response
    ?.status;
  if (status === 413 || status === 422) return IMPORT_TOO_LARGE_FALLBACK;
  if (status === 429 || status === 503) return IMPORT_BUSY_FALLBACK;
  return IMPORT_FAILED_FALLBACK;
}
