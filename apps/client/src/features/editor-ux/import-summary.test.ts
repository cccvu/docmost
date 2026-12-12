import { describe, expect, it } from "vitest";
import { IMPORT_FAILED_FALLBACK } from "./import-error-message";
import { importFailures, importSummary } from "./import-summary";

/**
 * CCC (wiki-v2 #1093): the toast that ends a page-file import. All stored keeps upstream's toast; some refused names the
 * count, the failed files and the last reason; none stored names the last reason. A toast that names a failure stays
 * open.
 */
const t = (key: string, options?: Record<string, unknown>) =>
  key.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(options?.[k]));
const refusal = {
  response: { status: 422, data: { message: "The content is too large." } },
};
const none = { names: [], lastError: undefined };
/** The loop's tracker after these files failed, the last with `lastError`. */
function failed(names: string[], lastError: unknown = refusal) {
  const failures = importFailures();
  for (const name of names) failures.add(name, name === names[names.length - 1] ? lastError : new Error("earlier"));
  return failures;
}

describe("importSummary (#1093)", () => {
  it("every file stored: upstream's success toast, closing after 5 s", () => {
    expect(importSummary(2, 2, none, t)).toMatchObject({
      color: "teal",
      title: "Successfully imported 2 pages",
      message: "Your import is complete.",
      autoClose: 5000,
    });
    expect(importSummary(1, 1, none, t).title).toBe(
      "Successfully imported 1 page",
    );
  });

  it("some files refused: says so with the count, the failed file and the last reason, and stays open", () => {
    expect(importSummary(2, 3, failed(["b.md"]), t)).toMatchObject({
      color: "orange",
      title: "Imported 2 of 3 files",
      message: "1 could not be imported (b.md). Last reason: The content is too large.",
      autoClose: false,
    });
  });

  it("names up to three failed files, then how many more", () => {
    expect(importSummary(1, 4, failed(["a.md", "b.md", "c.md"]), t).message).toBe(
      "3 could not be imported (a.md, b.md, c.md). Last reason: The content is too large.",
    );
    expect(
      importSummary(1, 6, failed(["a.md", "b.md", "c.md", "d.md", "e.md"]), t).message,
    ).toBe(
      "5 could not be imported (a.md, b.md, c.md and 2 more). Last reason: The content is too large.",
    );
  });

  it("the tracker keeps every failed name in order and the last error", () => {
    const failures = importFailures();
    const last = new Error("last");
    failures.add("a.md", new Error("first"));
    failures.add("b.md", last);
    expect(failures.names).toEqual(["a.md", "b.md"]);
    expect(failures.lastError).toBe(last);
  });

  it("no file stored: names the last reason, or asks to try again without one, and stays open", () => {
    expect(importSummary(0, 1, failed(["a.md"]), t)).toMatchObject({
      color: "red",
      title: "Failed to import pages",
      message: "Unable to import pages: The content is too large.",
      autoClose: false,
    });
    expect(importSummary(0, 2, failed(["a.md", "b.md"], new Error("Network Error")), t).message).toBe(
      `Unable to import pages: ${IMPORT_FAILED_FALLBACK}.`,
    );
    expect(importSummary(0, 1, none, t).message).toBe(
      "Unable to import pages. Please try again.",
    );
  });
});
