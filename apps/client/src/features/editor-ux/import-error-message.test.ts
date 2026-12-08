import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  IMPORT_BUSY_FALLBACK,
  IMPORT_FAILED_FALLBACK,
  IMPORT_TOO_LARGE_FALLBACK,
  importErrorReason,
} from "./import-error-message";

/**
 * CCC #649/#1080/#1055: the import toasts show the engine's own reason. Reasons end in a period and the toast template
 * adds one ("…: {{reason}}."), so the reason is returned without its trailing period. A single-file import that
 * imported nothing names its last refusal instead of "Please try again", and a reason the engine did not send falls
 * back to a line chosen by status: split the file (413, 422), try later (429, 503), or a generic line.
 */
const template = (reason: string) =>
  "Something went wrong while importing pages: {{reason}}.".replace(
    "{{reason}}",
    reason,
  );

describe("importErrorReason", () => {
  it("strips the trailing period of a stored task message", () => {
    expect(
      importErrorReason("Import failed: x.md: only one import runs at a time."),
    ).toBe("Import failed: x.md: only one import runs at a time");
    expect(importErrorReason("x.. ")).toBe("x");
    expect(importErrorReason("  no period  ")).toBe("no period");
  });

  it("interpolated into the toast template, ends in exactly one period", () => {
    const text = template(importErrorReason("The content is too large."));
    expect(text).toBe(
      "Something went wrong while importing pages: The content is too large.",
    );
    expect(text.endsWith("..")).toBe(false);
  });

  it("reads an error response's message, and joins a message list", () => {
    expect(
      importErrorReason({
        response: {
          status: 422,
          data: {
            message: "The content is too large or complex.",
            code: "content_too_complex",
          },
        },
      }),
    ).toBe("The content is too large or complex");
    expect(
      importErrorReason({ response: { data: { message: ["a.", " ", "b."] } } }),
    ).toBe("a.; b");
  });

  it("falls back by status when the engine sent no message", () => {
    expect(
      importErrorReason({
        response: { status: 413, data: "<html>413</html>" },
      }),
    ).toBe(IMPORT_TOO_LARGE_FALLBACK);
    expect(importErrorReason({ response: { status: 422, data: {} } })).toBe(
      IMPORT_TOO_LARGE_FALLBACK,
    );
    expect(importErrorReason({ response: { status: 429 } })).toBe(
      IMPORT_BUSY_FALLBACK,
    );
    expect(
      importErrorReason({
        response: { status: 503, data: { message: " . " } },
      }),
    ).toBe(IMPORT_BUSY_FALLBACK);
    expect(IMPORT_TOO_LARGE_FALLBACK).toMatch(/split/);
    expect(IMPORT_BUSY_FALLBACK).toMatch(/try again later/);
  });

  it("never reads 'undefined': no response, no input, or a non-string message", () => {
    for (const input of [
      undefined,
      null,
      "",
      {},
      new Error("Network Error"),
      { response: { status: 500, data: { message: 42 } } },
    ]) {
      const reason = importErrorReason(input);
      expect(reason).toBe(IMPORT_FAILED_FALLBACK);
      expect(reason).not.toMatch(/undefined/);
    }
  });
});

describe("import modal call sites (seam §73)", () => {
  const src = readFileSync(
    join(__dirname, "../page/components/page-import-modal.tsx"),
    "utf8",
  );

  it("the zip upload, task and status-poll toasts read their reason through importErrorReason", () => {
    expect(src).toMatch(/message:\s*importErrorReason\(\s*err\s*\)/);
    expect(src).toMatch(
      /reason:\s*importErrorReason\(\s*fileTask\.errorMessage\s*\)/,
    );
    expect(src).toMatch(/reason:\s*importErrorReason\(\s*err\s*\)/);
    expect(src).not.toMatch(/err\?\.response\.data\.message/);
  });

  it("a single-file import that imported nothing names its last refusal", () => {
    expect(src).toMatch(/lastError\s*=\s*err\s*;/);
    expect(src).toMatch(/reason:\s*importErrorReason\(\s*lastError\s*\)/);
  });
});
