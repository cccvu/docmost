import { describe, expect, it } from "vitest";
// NOTE: import the REAL instance (do not vi.mock it here). This pins the transport config (#46: an
// `/api` baseURL is an ALB 403), which the module-mocked routing tests can't see.
import platformApi from "@/lib/platform-client";

describe("platform-client transport config (issue #46)", () => {
  it("is root-relative (no /api baseURL) so /auth/* and /bff/* resolve to the platform surface", () => {
    // A `/api` baseURL would send login back to Docmost's ALB-blocked path.
    expect(platformApi.defaults.baseURL).toBeUndefined();
  });

  it("sends credentials so the platform session + relayed Docmost cookie ride the requests", () => {
    expect(platformApi.defaults.withCredentials).toBe(true);
  });
});
