// @vitest-environment node
//
// Unit tests for the fork-owned Vite build plugin. They exercise the PURE helpers
// (no Vite, no Rolldown) so the compression and the plugin's budget wiring are proven on a synthetic
// bundle and a temp dir — the real build wires the same functions through the plugin hooks. The budget
// policy itself is tested in bundle-budget.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

import { type BundleLike } from "./bundle-budget";
import { asset, chunk } from "./bundle-fixtures";
import {
  brotliBytes,
  brotliSize,
  compressSiblings,
  gzipBytes,
  gzipSize,
  precompressAndBudget,
  shouldPrecompress,
} from "./precompress";

describe("shouldPrecompress", () => {
  it.each([
    ["assets/index-abc.js", 4096, true],
    ["assets/index-abc.mjs", 4096, true],
    ["assets/index-abc.css", 4096, true],
    ["manifest.json", 4096, true],
    ["assets/logo-abc.svg", 4096, true],
    ["assets/index-abc.js.map", 4096, true],
    ["robots.txt", 4096, true],
    ["sitemap.xml", 4096, true],
    ["site.webmanifest", 4096, true],
    // the server rewrites index.html at boot (window.CONFIG) — a .br sibling would be STALE
    ["index.html", 1 << 20, false],
    ["nested/page.html", 1 << 20, false],
    // binary / already-compressed formats
    ["assets/logo-abc.png", 4096, false],
    ["assets/font-abc.woff2", 4096, false],
    ["assets/index-abc.js.br", 4096, false],
    ["assets/index-abc.js.gz", 4096, false],
    // below the size floor a sibling costs a request but saves nothing
    ["assets/tiny-abc.js", 1023, false],
    ["assets/tiny-abc.js", 1024, true],
  ])("%s (%d bytes) -> %s", (file, size, expected) => {
    expect(shouldPrecompress(file, size)).toBe(expected);
  });
});

describe("brotliSize / gzipSize", () => {
  it("report the compressed byte count of compressible input", () => {
    const buf = Buffer.from("const x = 1;\n".repeat(2000));
    expect(brotliSize(buf)).toBeLessThan(buf.length / 10);
    expect(gzipSize(buf)).toBeLessThan(buf.length / 10);
    expect(brotliSize(buf)).toBeGreaterThan(0);
    expect(gzipSize(buf)).toBeGreaterThan(0);
  });
  it("accept strings too", () => {
    expect(brotliSize("x".repeat(5000))).toBeLessThan(200);
  });
});

describe("compressSiblings", () => {
  let dir: string;
  const compressible =
    "export const s = " + JSON.stringify("hello world ".repeat(4000)) + ";\n";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccc-precompress-"));
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "assets", "index-abc.js"), compressible);
    writeFileSync(
      join(dir, "assets", "index-abc.css"),
      ".a{color:red}\n".repeat(500),
    );
    writeFileSync(
      join(dir, "index.html"),
      "<html>" + "<p>x</p>".repeat(2000) + "</html>",
    );
    writeFileSync(join(dir, "assets", "noise-abc.json"), randomBytes(8192)); // incompressible
    writeFileSync(join(dir, "assets", "tiny-abc.js"), "export const t = 1;\n"); // < 1024 B
    writeFileSync(join(dir, "assets", "logo-abc.png"), randomBytes(4096));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("writes .br and .gz siblings that decompress to the source", () => {
    const result = compressSiblings(dir);
    const js = join(dir, "assets", "index-abc.js");
    expect(existsSync(js + ".br")).toBe(true);
    expect(existsSync(js + ".gz")).toBe(true);
    expect(brotliDecompressSync(readFileSync(js + ".br")).toString()).toBe(
      compressible,
    );
    expect(gunzipSync(readFileSync(js + ".gz")).toString()).toBe(compressible);
    expect(statSync(js + ".br").size).toBeLessThan(statSync(js).size);
    expect(statSync(js + ".gz").size).toBeLessThan(statSync(js).size);
    expect(existsSync(join(dir, "assets", "index-abc.css.br"))).toBe(true);
    expect(existsSync(join(dir, "assets", "index-abc.css.gz"))).toBe(true);
    expect(result.written).toEqual(
      expect.arrayContaining([
        "assets/index-abc.js.br",
        "assets/index-abc.js.gz",
        "assets/index-abc.css.br",
        "assets/index-abc.css.gz",
      ]),
    );
    expect(result.written).toHaveLength(4);
  });

  it("never precompresses HTML (the server rewrites index.html at boot)", () => {
    compressSiblings(dir);
    expect(existsSync(join(dir, "index.html.br"))).toBe(false);
    expect(existsSync(join(dir, "index.html.gz"))).toBe(false);
  });

  it("skips files whose compressed form would not be smaller, tiny files and binaries", () => {
    const result = compressSiblings(dir);
    expect(existsSync(join(dir, "assets", "noise-abc.json.br"))).toBe(false);
    expect(existsSync(join(dir, "assets", "noise-abc.json.gz"))).toBe(false);
    expect(existsSync(join(dir, "assets", "tiny-abc.js.br"))).toBe(false);
    expect(existsSync(join(dir, "assets", "logo-abc.png.br"))).toBe(false);
    expect(result.skipped).toContain("assets/noise-abc.json");
  });

  it("is idempotent: a second run writes byte-identical siblings and never compresses its own output", () => {
    const first = compressSiblings(dir);
    const br = readFileSync(join(dir, "assets", "index-abc.js.br"));
    const gz = readFileSync(join(dir, "assets", "index-abc.js.gz"));
    const again = compressSiblings(dir);
    expect(again.written).toEqual(first.written);
    expect(readFileSync(join(dir, "assets", "index-abc.js.br")).equals(br)).toBe(true);
    expect(readFileSync(join(dir, "assets", "index-abc.js.gz")).equals(gz)).toBe(true);
    // .br/.gz never get siblings of their own
    expect(existsSync(join(dir, "assets", "index-abc.js.br.br"))).toBe(false);
    expect(existsSync(join(dir, "assets", "index-abc.js.gz.br"))).toBe(false);
  });

  it("rewrites a stale sibling even when it is newer than its source (never trusts mtime)", () => {
    const js = join(dir, "assets", "index-abc.js");
    const stale = "export const stale = " + JSON.stringify("old build ".repeat(3000)) + ";\n";
    writeFileSync(js + ".br", brotliBytes(stale));
    writeFileSync(js + ".gz", gzipBytes(stale));
    // The siblings look fresh: newer than the source.
    const future = new Date(Date.now() + 60_000);
    utimesSync(js + ".br", future, future);
    utimesSync(js + ".gz", future, future);
    const result = compressSiblings(dir);
    expect(brotliDecompressSync(readFileSync(js + ".br")).toString()).toBe(compressible);
    expect(gunzipSync(readFileSync(js + ".gz")).toString()).toBe(compressible);
    expect(result.written).toEqual(
      expect.arrayContaining(["assets/index-abc.js.br", "assets/index-abc.js.gz"]),
    );
    expect(result.brBytes).toBe(
      statSync(js + ".br").size + statSync(join(dir, "assets", "index-abc.css.br")).size,
    );
  });

  it("removes a stale sibling when the source is now incompressible", () => {
    const noise = join(dir, "assets", "noise-abc.json");
    writeFileSync(noise + ".br", brotliBytes("{}".repeat(2000)));
    writeFileSync(noise + ".gz", gzipBytes("{}".repeat(2000)));
    const result = compressSiblings(dir);
    expect(existsSync(noise + ".br")).toBe(false);
    expect(existsSync(noise + ".gz")).toBe(false);
    expect(result.skipped).toContain("assets/noise-abc.json");
  });

  it("removes a stale sibling when the source is no longer eligible (below the size floor)", () => {
    const tiny = join(dir, "assets", "tiny-abc.js");
    writeFileSync(tiny + ".br", brotliBytes("export const t = 0;\n".repeat(200)));
    writeFileSync(tiny + ".gz", gzipBytes("export const t = 0;\n".repeat(200)));
    compressSiblings(dir);
    expect(existsSync(tiny + ".br")).toBe(false);
    expect(existsSync(tiny + ".gz")).toBe(false);
  });
});

describe("precompressAndBudget (plugin factory)", () => {
  it("is a build-only Vite plugin named ccc:precompress", () => {
    const plugin = precompressAndBudget();
    expect(plugin.name).toBe("ccc:precompress");
    expect(plugin.apply).toBe("build");
    expect(typeof plugin.generateBundle).toBe("function");
    expect(typeof plugin.closeBundle).toBe("function");
  });
});

// ── Plugin hooks driven directly (no Vite) ───────────────────────────────────────────────────────

/** The slice of Rollup's PluginContext the hooks call. `error` throws like the real one does. */
type HookCtx = {
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
};
const hookCtx = (): HookCtx => ({
  warn: vi.fn(),
  error: vi.fn((m: unknown) => {
    throw new Error(String(m));
  }),
});

/** The hooks with `this` bound to our context. Vite may wrap a hook as `{ handler }`; unwrap either. */
function pluginHooks(plugin: ReturnType<typeof precompressAndBudget>) {
  const unwrap = (h: unknown): unknown =>
    typeof h === "function" ? h : (h as { handler?: unknown } | undefined)?.handler;
  return {
    configResolved: unwrap(plugin.configResolved) as (
      this: HookCtx,
      config: unknown,
    ) => void,
    generateBundle: unwrap(plugin.generateBundle) as (
      this: HookCtx,
      options: unknown,
      bundle: BundleLike,
    ) => void,
    closeBundle: unwrap(plugin.closeBundle) as (
      this: HookCtx,
      error?: Error,
    ) => void,
  };
}

/** The fields of ResolvedConfig the plugin reads, with a silent logger so the size table stays out of the test log. */
const fakeConfig = (root: string, outDir = "dist") => ({
  root,
  build: { outDir, write: true },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
});

const entryCode =
  "export const s = " + JSON.stringify("hello world ".repeat(4000)) + ";\n";
/** One entry chunk, compressible, no CSS — brotli lands well above 1 B and well below 1 MB. */
const oneEntryBundle = (): BundleLike => ({
  "assets/index-abc.js": chunk({
    fileName: "assets/index-abc.js",
    isEntry: true,
    code: entryCode,
    moduleIds: ["/repo/src/main.tsx"],
    viteMetadata: { importedCss: new Set() },
  }),
});
const TINY_BUDGET = { initialJsBrotli: 1, initialCssBrotli: 1 };
const ROOMY_BUDGET = { initialJsBrotli: 1_000_000, initialCssBrotli: 1_000_000 };

describe("precompressAndBudget strict mode", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ccc-precompress-strict-"));
    // Neither env may leak in from the developer's shell: the plugin reads both.
    vi.stubEnv("BUNDLE_BUDGET_STRICT", undefined);
    vi.stubEnv("BUNDLE_REPORT_PATH", undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** Run configResolved + generateBundle on a fresh plugin; returns the ctx and what generateBundle threw. */
  function runGenerate(
    opts: Parameters<typeof precompressAndBudget>[0],
    bundle: BundleLike = oneEntryBundle(),
  ) {
    const plugin = precompressAndBudget(opts);
    const hooks = pluginHooks(plugin);
    const ctx = hookCtx();
    hooks.configResolved.call(ctx, fakeConfig(root));
    let thrown: unknown;
    try {
      hooks.generateBundle.call(ctx, {}, bundle);
    } catch (e) {
      thrown = e;
    }
    return { hooks, ctx, thrown };
  }

  it("strict: true — a budget violation fails the build via this.error, naming the budget", () => {
    const { ctx, thrown } = runGenerate({ strict: true, budget: TINY_BUDGET });
    expect(thrown).toBeInstanceOf(Error);
    expect(ctx.error).toHaveBeenCalledTimes(1);
    const message = String(ctx.error.mock.calls[0][0]);
    expect(message).toMatch(/bundle invariant violation/);
    expect(message).toMatch(/initial JS [\d,]+ brotli exceeds the budget of 1 /);
    expect(ctx.warn).not.toHaveBeenCalled();
  });

  it("strict: false — the same violation only warns and tells you how to make it fail", () => {
    const { ctx, thrown } = runGenerate({ strict: false, budget: TINY_BUDGET });
    expect(thrown).toBeUndefined();
    expect(ctx.warn).toHaveBeenCalledTimes(1);
    const message = String(ctx.warn.mock.calls[0][0]);
    expect(message).toMatch(/exceeds the budget of 1 /);
    expect(message).toContain("BUNDLE_BUDGET_STRICT=1");
    expect(ctx.error).not.toHaveBeenCalled();
  });

  it("strict omitted + BUNDLE_BUDGET_STRICT=1 — the env alone selects the error path", () => {
    vi.stubEnv("BUNDLE_BUDGET_STRICT", "1");
    const { ctx, thrown } = runGenerate({ budget: TINY_BUDGET });
    expect(thrown).toBeInstanceOf(Error);
    expect(ctx.error).toHaveBeenCalledTimes(1);
    expect(ctx.warn).not.toHaveBeenCalled();
  });

  it("strict omitted + env unset — warns only (the default is advisory)", () => {
    const { ctx, thrown } = runGenerate({ budget: TINY_BUDGET });
    expect(thrown).toBeUndefined();
    expect(ctx.warn).toHaveBeenCalledTimes(1);
    expect(ctx.error).not.toHaveBeenCalled();
  });

  it("a passing budget neither warns nor errors, in either mode", () => {
    for (const strict of [true, false]) {
      const { ctx, thrown } = runGenerate({ strict, budget: ROOMY_BUDGET });
      expect(thrown, `strict=${strict}`).toBeUndefined();
      expect(ctx.warn, `strict=${strict}`).not.toHaveBeenCalled();
      expect(ctx.error, `strict=${strict}`).not.toHaveBeenCalled();
    }
  });

  describe("budget headroom (within 2% of the cap)", () => {
    // Incompressible entry code (a few KB of brotli), so a ratio just above 98% is reachable in whole
    // bytes. The entry's brotli size is the whole initial JS total: no CSS, one chunk.
    const code = `export const r = "${randomBytes(4096).toString("hex")}";\n`;
    const bundle = (): BundleLike => ({
      "assets/index-abc.js": chunk({
        fileName: "assets/index-abc.js",
        isEntry: true,
        code,
        moduleIds: ["/repo/src/main.tsx"],
        viteMetadata: { importedCss: new Set() },
      }),
    });
    const jsBr = () => brotliSize(code);
    const nearCap = () => ({
      initialJsBrotli: Math.ceil(jsBr() / 0.985),
      initialCssBrotli: 1_000_000,
    });
    const reportAt = () => join(root, "report", "bundle-report.json");
    const readReport = () =>
      JSON.parse(readFileSync(reportAt(), "utf8")) as { headroomWarnings?: unknown };

    it("under 98% of the budget: no warning in either mode", () => {
      for (const strict of [true, false]) {
        const budget = { initialJsBrotli: Math.ceil(jsBr() / 0.9), initialCssBrotli: 1_000_000 };
        const { ctx, thrown } = runGenerate({ strict, budget }, bundle());
        expect(thrown, `strict=${strict}`).toBeUndefined();
        expect(ctx.warn, `strict=${strict}`).not.toHaveBeenCalled();
      }
    });

    it("above 98% and within the budget: warns, and strict mode still does not fail", () => {
      for (const strict of [true, false]) {
        const { ctx, thrown } = runGenerate({ strict, budget: nearCap() }, bundle());
        expect(thrown, `strict=${strict}`).toBeUndefined();
        expect(ctx.error, `strict=${strict}`).not.toHaveBeenCalled();
        expect(ctx.warn, `strict=${strict}`).toHaveBeenCalledTimes(1);
        expect(String(ctx.warn.mock.calls[0][0])).toMatch(
          /^\[ccc:precompress\] initial JS [\d,]+ brotli is 98\.\d% of the budget of /,
        );
      }
    });

    it("records the advisory as headroomWarnings in the JSON report", () => {
      vi.stubEnv("BUNDLE_REPORT_PATH", reportAt());
      runGenerate({ strict: true, budget: nearCap() }, bundle());
      const { headroomWarnings } = readReport();
      expect(headroomWarnings).toHaveLength(1);
      expect((headroomWarnings as string[])[0]).toMatch(
        /^initial JS [\d,]+ brotli is 98\.\d% of the budget of /,
      );
    });

    it("with ample headroom the report carries an empty headroomWarnings", () => {
      vi.stubEnv("BUNDLE_REPORT_PATH", reportAt());
      runGenerate({ strict: true, budget: ROOMY_BUDGET }, bundle());
      expect(readReport().headroomWarnings).toEqual([]);
    });

    it("never writes a CI annotation itself, even under GitHub Actions", () => {
      const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.stubEnv("GITHUB_ACTIONS", "true");
      runGenerate({ strict: true, budget: nearCap() }, bundle());
      expect(write.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("::"))).toEqual([]);
    });
  });

  it("an inlined webfont in emitted CSS is a violation (fails strict, warns otherwise)", () => {
    for (const strict of [true, false]) {
      const plugin = precompressAndBudget({
        strict,
        budget: { initialJsBrotli: 1_000_000, initialCssBrotli: 1_000_000 },
      });
      const hooks = pluginHooks(plugin);
      const ctx = hookCtx();
      hooks.configResolved.call(ctx, fakeConfig(root));
      const bundle: BundleLike = {
        ...oneEntryBundle(),
        "assets/katex-a.css": asset(
          "assets/katex-a.css",
          "@font-face{src:url(data:font/woff2;base64,d09GMgAB)}",
        ),
      };
      let thrown: unknown;
      try {
        hooks.generateBundle.call(ctx, {}, bundle);
      } catch (e) {
        thrown = e;
      }
      const sink = strict ? ctx.error : ctx.warn;
      expect(sink, `strict=${strict}`).toHaveBeenCalledTimes(1);
      expect(String(sink.mock.calls[0][0])).toMatch(
        /assets\/katex-a\.css: .*inlined as a data: URI/,
      );
      expect(thrown instanceof Error, `strict=${strict}`).toBe(strict);
    }
  });

  describe("closeBundle after generateBundle", () => {
    // Vite runs closeBundle even after a failed build, and `dist` already holds the copied public/
    // files by then: a failed build must not be decorated with siblings.
    const appJs = () => join(root, "dist", "assets", "app-abc.js");
    beforeEach(() => {
      mkdirSync(join(root, "dist", "assets"), { recursive: true });
      writeFileSync(appJs(), "export const a = " + JSON.stringify("app ".repeat(2000)) + ";\n");
    });

    it("writes NO .br/.gz siblings after a strict-mode failure", () => {
      const { hooks, ctx, thrown } = runGenerate({ strict: true, budget: TINY_BUDGET });
      expect(thrown).toBeInstanceOf(Error);
      hooks.closeBundle.call(ctx, undefined);
      expect(existsSync(appJs() + ".br")).toBe(false);
      expect(existsSync(appJs() + ".gz")).toBe(false);
    });

    it("writes NO siblings when Vite hands closeBundle a build error", () => {
      const { hooks, ctx, thrown } = runGenerate({ strict: true, budget: ROOMY_BUDGET });
      expect(thrown).toBeUndefined();
      hooks.closeBundle.call(ctx, new Error("some other plugin failed"));
      expect(existsSync(appJs() + ".br")).toBe(false);
      expect(existsSync(appJs() + ".gz")).toBe(false);
    });

    it("control: the same flow with a passing budget DOES write the siblings", () => {
      const { hooks, ctx, thrown } = runGenerate({ strict: true, budget: ROOMY_BUDGET });
      expect(thrown).toBeUndefined();
      hooks.closeBundle.call(ctx, undefined);
      expect(existsSync(appJs() + ".br")).toBe(true);
      expect(existsSync(appJs() + ".gz")).toBe(true);
      expect(brotliDecompressSync(readFileSync(appJs() + ".br")).toString()).toBe(
        readFileSync(appJs(), "utf8"),
      );
    });

    it("control: a NON-strict violation still writes the siblings (the build did not fail)", () => {
      const { hooks, ctx, thrown } = runGenerate({ strict: false, budget: TINY_BUDGET });
      expect(thrown).toBeUndefined();
      hooks.closeBundle.call(ctx, undefined);
      expect(existsSync(appJs() + ".br")).toBe(true);
      expect(existsSync(appJs() + ".gz")).toBe(true);
    });
  });
});

describe("compressSiblings cache", () => {
  type Cache = NonNullable<Parameters<typeof compressSiblings>[1]>;
  let dir: string;
  const rel = "assets/index-abc.js";
  const source =
    "export const s = " + JSON.stringify("on-disk source ".repeat(4000)) + ";\n";
  // A DIFFERENT, still-compressible payload: if its bytes end up on disk, the cache was used.
  const sentinel = "cached sentinel content ".repeat(2000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccc-precompress-cache-"));
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, rel), source);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const js = () => join(dir, rel);

  it("uses the cached .br/.gz when the cached raw equals the on-disk source", () => {
    const cache: Cache = new Map([
      [rel, { raw: Buffer.from(source), br: brotliBytes(sentinel), gz: gzipBytes(sentinel) }],
    ]);
    const result = compressSiblings(dir, cache);
    expect(result.written).toEqual([rel + ".br", rel + ".gz"]);
    // valid streams, but they decompress to the SENTINEL, not the source: the cache was used
    expect(brotliDecompressSync(readFileSync(js() + ".br")).toString()).toBe(sentinel);
    expect(gunzipSync(readFileSync(js() + ".gz")).toString()).toBe(sentinel);
    expect(result.brBytes).toBe(brotliBytes(sentinel).length);
  });

  it("ignores a cache entry whose raw differs from the on-disk source (a later plugin rewrote the file)", () => {
    const cache: Cache = new Map([
      [
        rel,
        {
          raw: Buffer.from(source + "// rewritten after generateBundle\n"),
          br: brotliBytes(sentinel),
          gz: gzipBytes(sentinel),
        },
      ],
    ]);
    compressSiblings(dir, cache);
    expect(brotliDecompressSync(readFileSync(js() + ".br")).toString()).toBe(source);
    expect(gunzipSync(readFileSync(js() + ".gz")).toString()).toBe(source);
  });

  it("ignores a cache entry keyed under a different path", () => {
    const cache: Cache = new Map([
      [
        "assets/other-abc.js",
        { raw: Buffer.from(source), br: brotliBytes(sentinel), gz: gzipBytes(sentinel) },
      ],
    ]);
    compressSiblings(dir, cache);
    expect(brotliDecompressSync(readFileSync(js() + ".br")).toString()).toBe(source);
  });
});
