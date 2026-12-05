import { describe, it, expect } from "vitest";
import catalog from "../../../public/locales/en-US/translation.json";
import { SOURCE_CODE_URL } from "./source-offer";

// wiki-v2 #973: the AGPL-3.0 §13 Corresponding Source offer. Its target is pinned here so a change is a deliberate,
// reviewed edit. NOT upstream Docmost code.
describe("SOURCE_CODE_URL", () => {
  it("is the public fork's wiki-v2 branch, exactly", () => {
    expect(SOURCE_CODE_URL).toBe("https://github.com/cccvu/docmost/tree/wiki-v2");
  });

  it("has its label and new-tab hint in the en-US catalog", () => {
    const keys = catalog as Record<string, string>;
    expect(keys["Source code"]).toBe("Source code");
    expect(keys["(opens in a new tab)"]).toBe("(opens in a new tab)");
  });
});
