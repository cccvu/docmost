// @vitest-environment node
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// embed-view.tsx's provider-less strings: i18next falls back to the English key for a catalog that lacks one.
const EMBED_KEYS = [
  "Embed",
  "Enter link to embed",
  "Unsupported embed provider",
];

const localesRel = "../../../public/locales/"; // a variable: Vite rewrites `new URL("<literal>", import.meta.url)`
const localesDir = fileURLToPath(new URL(localesRel, import.meta.url));
const locales = readdirSync(localesDir, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

const catalog = (locale: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(join(localesDir, locale, "translation.json"), "utf8"),
  );

describe("embed locale keys", () => {
  it("sees every shipped catalog", () => {
    expect(locales).toHaveLength(12);
    expect(locales).toContain("en-US");
  });

  it.each(locales)(
    "%s translates every provider-less embed string",
    (locale) => {
      const keys = catalog(locale);
      for (const key of EMBED_KEYS) {
        const value = keys[key];
        expect(
          typeof value === "string" && value.trim() !== "",
          `${locale}: ${key}`,
        ).toBe(true);
        if (locale !== "en-US")
          expect(value, `${locale}: ${key}`).not.toBe(key);
      }
    },
  );

  it("en-US maps each key to itself", () => {
    const keys = catalog("en-US");
    for (const key of EMBED_KEYS) expect(keys[key]).toBe(key);
  });
});
