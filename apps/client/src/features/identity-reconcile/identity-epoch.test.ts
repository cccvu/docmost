import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bumpIdentityEpoch, IDENTITY_EPOCH_KEY } from "./identity-epoch";

// wiki-v2 #125: a same-origin localStorage key that every identity boundary (a sign-in, a sign-out) sets to a fresh
// opaque value. Other same-origin pages (the admin console) watch it and reload, so nothing rendered for the previous
// identity survives. The key and its meaning are a cross-app contract: never identity data, only a random value.
describe("bumpIdentityEpoch (#125)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.removeItem(IDENTITY_EPOCH_KEY);
  });

  it("is the exact key the console watches", () => {
    expect(IDENTITY_EPOCH_KEY).toBe("ccc-identity-epoch");
  });

  it("writes a fresh opaque value on every call", () => {
    bumpIdentityEpoch();
    const first = localStorage.getItem(IDENTITY_EPOCH_KEY);
    bumpIdentityEpoch();
    const second = localStorage.getItem(IDENTITY_EPOCH_KEY);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).not.toBe(first);
  });

  it("never throws when storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    expect(() => bumpIdentityEpoch()).not.toThrow();
  });

  it("never throws without crypto.randomUUID (an insecure context)", () => {
    vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      throw new TypeError("not available");
    });
    expect(() => bumpIdentityEpoch()).not.toThrow();
  });
});

// The behaviour of each call site is pinned next to it (use-passwordless.test.tsx, auth-service.test.ts,
// native-logout.test.ts). This pins the set: a new place that opens a wiki session after a sign-in must bump too.
describe("identity epoch call sites (#125)", () => {
  const SRC = join(__dirname, "../..");
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });
  }
  const code = (path: string) =>
    readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

  it("only the sign-in funnel and the same-identity 401 re-mint open a wiki session", () => {
    const callers = sources(SRC)
      .filter((f) => /\bopenDocmostSession\(\)/.test(code(f)))
      .map((f) => relative(SRC, f))
      .sort();
    expect(callers).toEqual([
      "features/auth/services/auth-service.ts", // the definition
      "features/public/hooks/use-passwordless.ts", // the sign-in funnel: bumps after verify
      "lib/api-client.ts", // the 401 re-mint: the same platform identity, no boundary
    ]);
  });

  it("the sign-in funnel bumps before it opens the wiki session", () => {
    const funnel = code(join(SRC, "features/public/hooks/use-passwordless.ts"));
    const bump = funnel.indexOf("bumpIdentityEpoch();");
    expect(bump).toBeGreaterThan(funnel.indexOf("await verify()"));
    expect(bump).toBeLessThan(funnel.indexOf("openDocmostSession()"));
  });
});
