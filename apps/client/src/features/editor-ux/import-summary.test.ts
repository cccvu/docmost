import { describe, expect, it } from "vitest";
import { IMPORT_FAILED_FALLBACK } from "./import-error-message";
import { importSummary } from "./import-summary";

/**
 * CCC (wiki-v2 #1093): the toast that ends a page-file import. All stored keeps upstream's toast; some refused names the
 * count and the last reason; none stored names the last reason. A toast that names a failure stays open.
 */
const t = (key: string, options?: Record<string, unknown>) =>
  key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(options?.[k]));
const refusal = {
  response: { status: 422, data: { message: "The content is too large." } },
};

describe("importSummary (#1093)", () => {
  it("every file stored: upstream's success toast, closing after 5 s", () => {
    expect(importSummary(2, 2, undefined, t)).toMatchObject({
      color: "teal",
      title: "Successfully imported 2 pages",
      message: "Your import is complete.",
      autoClose: 5000,
    });
    expect(importSummary(1, 1, undefined, t).title).toBe(
      "Successfully imported 1 page",
    );
  });

  it("some files refused: says so with the count and the last reason, and stays open", () => {
    expect(importSummary(2, 3, refusal, t)).toMatchObject({
      color: "orange",
      title: "Imported 2 of 3 files",
      message: "1 could not be imported. Last reason: The content is too large.",
      autoClose: false,
    });
  });

  it("no file stored: names the last reason, or asks to try again without one, and stays open", () => {
    expect(importSummary(0, 1, refusal, t)).toMatchObject({
      color: "red",
      title: "Failed to import pages",
      message: "Unable to import pages: The content is too large.",
      autoClose: false,
    });
    expect(importSummary(0, 2, new Error("Network Error"), t).message).toBe(
      `Unable to import pages: ${IMPORT_FAILED_FALLBACK}.`,
    );
    expect(importSummary(0, 1, undefined, t).message).toBe(
      "Unable to import pages. Please try again.",
    );
  });
});
