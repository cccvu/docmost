// Fork-owned Vite build plugin (SPA asset delivery). One plugin, two jobs, zero npm deps
// (node:zlib / node:fs / node:path only):
//
//  1. `generateBundle` — measure every JS/CSS output once (raw, gzip, brotli) and run the budget POLICY in
//     `bundle-budget.ts` over it: the initial-set size table, no `mustStayLazy` package in an initial chunk,
//     the initial JS / CSS brotli totals under `budget`, and no base64-inlined woff/woff2 in emitted CSS. In
//     strict mode (`strict: true` or `BUNDLE_BUDGET_STRICT=1`) a violation FAILS the build; otherwise it
//     warns. An initial total within 2% of its budget only warns, in either mode.
//
//  2. `closeBundle` — the sibling MECHANISM: after Vite has written `dist`, write `<file>.br` + `<file>.gz`
//     siblings for every compressible text asset >= 1 KiB, reusing the brotli/gzip bytes step 1 computed.
//     `@fastify/static { preCompressed: true }` picks the sibling that matches Accept-Encoding and falls
//     back to identity. HTML is NEVER precompressed: the server rewrites `dist/index.html` on disk at boot
//     (it injects `window.CONFIG`), so an `index.html.br` sibling would be stale and serve a config-less page.
//
// The pure helpers are exported so the unit tests (precompress.test.ts) hit real logic without Vite.
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from "node:zlib";
import type { Plugin, ResolvedConfig, Rollup } from "vite";
import {
  budgetHeadroomWarnings,
  checkBudget,
  findInlinedFonts,
  findLazyViolations,
  fmt,
  initialSet,
  renderTable,
  type BundleBudget,
  type BundleLike,
  type BundleReport,
  type SizeRow,
} from "./bundle-budget";

// ── Pure helpers ─────────────────────────────────────────────────────────────────────────────────

/** Text formats worth a precompressed sibling. Binary/already-compressed formats (images, fonts) are not. */
export const PRECOMPRESS_EXTENSIONS: ReadonlySet<string> = new Set([
  ".js",
  ".mjs",
  ".css",
  ".svg",
  ".json",
  ".txt",
  ".xml",
  ".webmanifest",
  ".map",
]);

/** Below this a sibling costs a stat/open on every request and saves almost nothing on the wire. */
export const PRECOMPRESS_MIN_BYTES = 1024;

const SIBLING_EXTENSIONS = [".br", ".gz"] as const;

export function shouldPrecompress(
  fileName: string,
  sizeBytes: number,
): boolean {
  if (sizeBytes < PRECOMPRESS_MIN_BYTES) return false;
  return PRECOMPRESS_EXTENSIONS.has(extname(fileName).toLowerCase());
}

const toBuffer = (input: Buffer | Uint8Array | string): Buffer =>
  typeof input === "string"
    ? Buffer.from(input, "utf8")
    : Buffer.isBuffer(input)
      ? input
      : Buffer.from(input);

/** Brotli at max quality, text mode, with the size hint — the same settings the siblings are written with. */
export function brotliBytes(input: Buffer | Uint8Array | string): Buffer {
  const buf = toBuffer(input);
  return brotliCompressSync(buf, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: buf.length,
    },
  });
}

/** gzip level 9. node:zlib writes mtime=0 into the header, so the output is deterministic for a given input. */
export function gzipBytes(input: Buffer | Uint8Array | string): Buffer {
  return gzipSync(toBuffer(input), { level: zlibConstants.Z_BEST_COMPRESSION });
}

export function brotliSize(input: Buffer | Uint8Array | string): number {
  return brotliBytes(input).length;
}

export function gzipSize(input: Buffer | Uint8Array | string): number {
  return gzipBytes(input).length;
}

export interface CompressSiblingsResult {
  /** Sibling files written, relative to `dir`, POSIX separators. */
  written: string[];
  /** Eligible sources for which at least one sibling was NOT written (it would not be smaller). */
  skipped: string[];
  /** Number of eligible source files considered. */
  files: number;
  /** Raw bytes of every eligible source. */
  rawBytes: number;
  /** Sum of the .br siblings written. */
  brBytes: number;
}

/** Pre-computed compressed forms keyed by the file's path relative to the out dir (see the plugin). */
type CompressedCache = Map<string, { raw: Buffer; br: Buffer; gz: Buffer }>;

const posix = (p: string): string => p.split(sep).join("/");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * Write `<file>.br` / `<file>.gz` next to every eligible file under `dir`. A sibling is written only when
 * it is smaller than the source, and always from the source's current bytes (an existing sibling is never
 * trusted: `preCompressed` would serve a stale one in place of the file). A sibling that is not written is
 * removed, so no stale sibling of a file still in `dir` survives from an earlier run. A sibling whose source
 * file is gone is left alone (Vite empties the output dir before each build). `.br`/`.gz` files are never
 * themselves compressed. HTML is never eligible.
 */
export function compressSiblings(
  dir: string,
  cache?: CompressedCache,
): CompressSiblingsResult {
  const result: CompressSiblingsResult = {
    written: [],
    skipped: [],
    files: 0,
    rawBytes: 0,
    brBytes: 0,
  };
  for (const file of walk(dir).sort()) {
    const ext = extname(file).toLowerCase();
    if ((SIBLING_EXTENSIONS as readonly string[]).includes(ext)) continue;
    const stat = statSync(file);
    if (!shouldPrecompress(file, stat.size)) {
      for (const sib of SIBLING_EXTENSIONS) rmSync(file + sib, { force: true });
      continue;
    }
    const rel = posix(relative(dir, file));
    result.files += 1;
    result.rawBytes += stat.size;

    const source = readFileSync(file);
    const cached = cache?.get(rel);
    const fresh = cached && cached.raw.equals(source) ? cached : undefined;
    let skipped = false;
    for (const sib of SIBLING_EXTENSIONS) {
      const target = file + sib;
      const compressed =
        sib === ".br"
          ? (fresh?.br ?? brotliBytes(source))
          : (fresh?.gz ?? gzipBytes(source));
      if (compressed.length >= source.length) {
        rmSync(target, { force: true });
        skipped = true;
        continue;
      }
      writeFileSync(target, compressed);
      if (sib === ".br") result.brBytes += compressed.length;
      result.written.push(rel + sib);
    }
    if (skipped) result.skipped.push(rel);
  }
  return result;
}

// ── The plugin ───────────────────────────────────────────────────────────────────────────────────

export interface PrecompressOptions {
  /** Brotli budgets for the initial set. Omit to only report. */
  budget?: BundleBudget;
  /** Package names (or scopes) that must never be bundled into an initial chunk. */
  mustStayLazy?: string[];
  /** Fail the build on a violation. Defaults to `process.env.BUNDLE_BUDGET_STRICT === "1"`. */
  strict?: boolean;
}

export function precompressAndBudget(opts: PrecompressOptions = {}): Plugin {
  let config: ResolvedConfig | undefined;
  // Set when a strict-mode violation fails the build: Vite still runs closeBundle (without the error),
  // and the out dir already holds the copied `public/` files — do not decorate a failed build.
  let failed = false;
  // Compressed forms computed in generateBundle, reused by closeBundle when the on-disk bytes are
  // identical (they are, unless a later plugin rewrote the file) — halves the brotli-11 cost.
  const cache: CompressedCache = new Map();

  return {
    name: "ccc:precompress",
    apply: "build",

    configResolved(resolved) {
      config = resolved;
    },

    generateBundle(_options, bundle) {
      const strict = opts.strict ?? process.env.BUNDLE_BUDGET_STRICT === "1";
      const like = bundle as unknown as BundleLike;
      const initial = initialSet(like);
      const initialChunks = new Set(initial.chunks);
      const initialCss = new Set(initial.css);

      const rows: SizeRow[] = [];
      for (const [fileName, out] of Object.entries(
        bundle as Rollup.OutputBundle,
      )) {
        const ext = extname(fileName).toLowerCase();
        let kind: SizeRow["kind"] | undefined;
        let source: Buffer | undefined;
        if (out.type === "chunk" && (ext === ".js" || ext === ".mjs")) {
          kind = "js";
          source = Buffer.from(out.code, "utf8");
        } else if (out.type === "asset" && ext === ".css") {
          kind = "css";
          source = toBuffer(out.source);
        }
        if (!kind || !source) continue;
        const br = brotliBytes(source);
        const gz = gzipBytes(source);
        if (shouldPrecompress(fileName, source.length))
          cache.set(fileName, { raw: source, br, gz });
        rows.push({
          file: fileName,
          kind,
          raw: source.length,
          gzip: gz.length,
          br: br.length,
          initial:
            kind === "js"
              ? initialChunks.has(fileName)
              : initialCss.has(fileName),
        });
      }
      rows.sort((a, b) => b.raw - a.raw || a.file.localeCompare(b.file));

      const totals = {
        initialJsRaw: 0,
        initialJsBrotli: 0,
        initialCssRaw: 0,
        initialCssBrotli: 0,
      };
      for (const r of rows) {
        if (!r.initial) continue;
        if (r.kind === "js") {
          totals.initialJsRaw += r.raw;
          totals.initialJsBrotli += r.br;
        } else {
          totals.initialCssRaw += r.raw;
          totals.initialCssBrotli += r.br;
        }
      }

      const report: BundleReport = {
        rows,
        initial,
        totals,
        lazyViolations: findLazyViolations(
          like,
          initial,
          opts.mustStayLazy ?? [],
        ),
        budgetViolations: opts.budget
          ? checkBudget(
              {
                initialJsBrotli: totals.initialJsBrotli,
                initialCssBrotli: totals.initialCssBrotli,
              },
              opts.budget,
            )
          : [],
        inlinedFonts: findInlinedFonts(like),
        budget: opts.budget,
        strict,
      };

      const log = config?.logger ?? console;
      log.info(
        `\n[ccc:precompress] bundle size report (#309)\n${renderTable(report)}\n`,
      );

      const reportPath = process.env.BUNDLE_REPORT_PATH;
      if (reportPath) {
        const abs = resolve(reportPath);
        const outDir = config
          ? resolve(config.root, config.build.outDir)
          : undefined;
        if (outDir && (abs === outDir || abs.startsWith(outDir + sep))) {
          this.warn(
            `BUNDLE_REPORT_PATH=${reportPath} points inside the build output — refusing to write the report there`,
          );
        } else {
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(
            abs,
            JSON.stringify(
              {
                ...report,
                initial: { chunks: initial.chunks, css: initial.css },
              },
              null,
              2,
            ),
          );
          log.info(`[ccc:precompress] wrote ${abs}`);
        }
      }

      // Near-cap advisory: warns in strict and non-strict mode alike, never fails the build.
      const headroom = opts.budget
        ? budgetHeadroomWarnings(
            {
              initialJsBrotli: totals.initialJsBrotli,
              initialCssBrotli: totals.initialCssBrotli,
            },
            opts.budget,
          )
        : [];
      for (const msg of headroom) {
        this.warn(`[ccc:precompress] ${msg}`);
        if (process.env.GITHUB_ACTIONS === "true") {
          process.stdout.write(`::warning title=Bundle budget::${msg}\n`);
        }
      }

      const problems = [
        ...report.lazyViolations,
        ...report.budgetViolations,
        ...report.inlinedFonts,
      ];
      if (problems.length) {
        const message = `[ccc:precompress] ${problems.length} bundle invariant violation(s):\n  - ${problems.join("\n  - ")}`;
        if (strict) {
          failed = true;
          this.error(message); // throws — fails the build
        } else {
          this.warn(
            `${message}\n  (set BUNDLE_BUDGET_STRICT=1 to fail the build)`,
          );
        }
      }
    },

    closeBundle(error) {
      if (error || failed || !config || config.build.write === false) return;
      const outDir = resolve(config.root, config.build.outDir);
      if (!existsSync(outDir)) return;
      const started = Date.now();
      const result = compressSiblings(outDir, cache);
      cache.clear();
      const log = config.logger ?? console;
      log.info(
        `[ccc:precompress] wrote ${result.written.length} .br/.gz sibling(s) in ${relative(config.root, outDir) || "."} ` +
          `(${fmt(result.rawBytes)} raw -> ${fmt(result.brBytes)} br across ${result.files} file(s), ` +
          `${result.skipped.length} skipped, ${Date.now() - started} ms)`,
      );
    },
  };
}
