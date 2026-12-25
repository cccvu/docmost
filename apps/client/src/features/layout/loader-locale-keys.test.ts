// @vitest-environment node
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The loader labels and the route error screen's home link. Component tests mock `t` as identity, so only
// this catches a key a catalog lacks (i18next then shows the English key).
const KEYS = ["Loading…", "Saving…", "Go to homepage"];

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

describe("loader and home-link locale keys", () => {
  it("sees every shipped catalog", () => {
    expect(locales).toHaveLength(12);
  });

  it.each(locales)("%s has every key", (locale) => {
    const keys = catalog(locale);
    for (const key of KEYS) {
      const value = keys[key];
      expect(
        typeof value === "string" && value.trim() !== "",
        `${locale}: ${key}`,
      ).toBe(true);
    }
  });
});
