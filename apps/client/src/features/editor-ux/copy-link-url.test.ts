import { describe, expect, it } from "vitest";
import { copyLinkUrl } from "./copy-link-url";

/**
 * CCC #1080: "Copy link" on an internal link builds an absolute URL. A same-page `#anchor` link (an imported page's
 * table of contents writes these) copies this page's URL with the anchor, never the site root with it. Every other
 * link copies as before.
 */
describe("copyLinkUrl (#1080)", () => {
  const loc = { origin: "https://w", pathname: "/s/sp/p/pg-abc" };

  it("a same-page #anchor copies this page's URL with the anchor", () => {
    expect(copyLinkUrl("#anchor-x", true, loc)).toBe(
      "https://w/s/sp/p/pg-abc#anchor-x",
    );
  });

  it("an internal path copies as before (origin + path)", () => {
    expect(copyLinkUrl("/s/sp/p/other-123#h", true, loc)).toBe(
      "https://w/s/sp/p/other-123#h",
    );
    expect(copyLinkUrl("/s/sp/p/other-123", true, loc)).toBe(
      "https://w/s/sp/p/other-123",
    );
  });

  it("an absolute internal link (same host) copies as it is, never prefixed with the origin", () => {
    expect(copyLinkUrl("https://w/s/sp/p/other-123", true, loc)).toBe(
      "https://w/s/sp/p/other-123",
    );
    expect(copyLinkUrl("http://w/s/sp/p/other-123#h", true, loc)).toBe(
      "http://w/s/sp/p/other-123#h",
    );
  });

  it("an external link, or a #link not marked internal, copies verbatim", () => {
    expect(copyLinkUrl("https://ext/x", false, loc)).toBe("https://ext/x");
    expect(copyLinkUrl("#x", false, loc)).toBe("#x");
  });
});
