import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { i18n as I18n } from "i18next";

// English strings are the keys, so only a non-English locale shows whether the
// http backend loaded anything: a backend that loads nothing still renders English.
const LOCALES = resolve(__dirname, "../public/locales");

const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
  const match = /^\/locales\/([A-Za-z-]+)\/translation\.json$/.exec(String(input));
  if (!match) return new Response("not found", { status: 404 });
  const body = readFileSync(resolve(LOCALES, match[1], "translation.json"), "utf8");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
});

let i18n: I18n;

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchStub);
  // The app's own instance and config (src/i18n.ts), not a copy.
  i18n = (await import("./i18n")).default;
  await i18n.changeLanguage("de-DE");
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("i18n http backend", () => {
  it("loads the non-English translation file from /locales", async () => {
    expect(fetchStub).toHaveBeenCalledWith(
      "/locales/de-DE/translation.json",
      expect.anything(),
    );
    expect(i18n.language).toBe("de-DE");
    expect(i18n.t("Settings")).toBe("Einstellungen");
    expect(i18n.t("Search")).toBe("Suche");
  });
});
