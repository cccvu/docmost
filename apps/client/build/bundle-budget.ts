// Fork-owned bundle-budget POLICY for the client build: what counts as the initial set, which
// packages must stay lazy, the brotli budget and its headroom advisory, the inlined-font rule, and the size
// table. Pure functions only; `precompress.ts` holds the one Vite plugin that runs them (and the sibling
// mechanism), so the budget gate and the .br/.gz writer share one brotli pass.
import { extname } from "node:path";

/** The subset of Rollup's OutputBundle the helpers read — so tests can pass a plain object. */
export type BundleLike = {
  [fileName: string]:
    | {
        type: "chunk";
        fileName: string;
        isEntry: boolean;
        imports: string[];
        dynamicImports: string[];
        moduleIds: string[];
        code: string;
        viteMetadata?: { importedCss: Set<string> };
      }
    | { type: "asset"; fileName: string; source: string | Uint8Array };
};

export interface InitialSet {
  /** Chunk file names in discovery order: entries first, then their static-import closure. */
  chunks: string[];
  /** CSS asset file names referenced by the initial chunks. */
  css: string[];
}

/**
 * The INITIAL SET = every `isEntry` chunk + the transitive closure of `imports` (static only — a chunk
 * reachable solely through `dynamicImports` is lazy and excluded) + the CSS those chunks reference.
 * This is exactly what the browser fetches before first paint (Vite emits `<link rel="modulepreload">`
 * for each static import of the entry).
 */
export function initialSet(bundle: BundleLike): InitialSet {
  const chunks: string[] = [];
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const [fileName, out] of Object.entries(bundle)) {
    if (out.type === "chunk" && out.isEntry) queue.push(fileName);
  }
  while (queue.length) {
    const name = queue.shift()!;
    if (seen.has(name)) continue;
    const out = bundle[name];
    if (!out || out.type !== "chunk") continue; // an external or an unknown import — not in the bundle
    seen.add(name);
    chunks.push(name);
    for (const dep of out.imports) if (!seen.has(dep)) queue.push(dep);
  }
  const css = new Set<string>();
  for (const name of chunks) {
    const out = bundle[name];
    if (out?.type === "chunk")
      for (const c of out.viteMetadata?.importedCss ?? []) css.add(c);
  }
  return { chunks, css: [...css] };
}

/**
 * Report every (initial chunk, package) pair where a module of a `mustStayLazy` package was bundled into
 * an initial chunk. Matching is on the package boundary of the LAST `node_modules/` segment, so pnpm's
 * `node_modules/.pnpm/<pkg>@<ver>/node_modules/<pkg>/…` layout resolves to `<pkg>`, and `mermaid-foo`
 * does not match `mermaid`. A scope (`@mermaid-js`) matches every package under it.
 */
export function findLazyViolations(
  bundle: BundleLike,
  initial: InitialSet,
  mustStayLazy: string[],
): string[] {
  const violations: string[] = [];
  for (const chunkName of initial.chunks) {
    const out = bundle[chunkName];
    if (!out || out.type !== "chunk") continue;
    const hits = new Map<string, string>();
    for (const rawId of out.moduleIds) {
      const id = rawId.replace(/\\/g, "/");
      for (const pkg of mustStayLazy) {
        if (hits.has(pkg)) continue;
        if (id.includes(`/node_modules/${pkg}/`)) hits.set(pkg, id);
      }
    }
    for (const [pkg, id] of hits) {
      violations.push(
        `${chunkName}: must-stay-lazy package "${pkg}" is in the initial set (${id})`,
      );
    }
  }
  return violations;
}

/** A webfont base64-inlined into CSS: `data:font/woff2;…`, `data:font/woff;…` or the legacy `application/font-woff`. */
const INLINED_FONT =
  /data:(?:font\/woff2?|application\/(?:x-)?font-woff2?)[;,]/i;

/**
 * Report every emitted CSS asset, initial or lazy, that carries a base64-inlined woff/woff2 font. vite.config's
 * `assetsInlineLimit` keeps fonts as files (fetched on demand, cached `immutable`); this fails the build if that
 * rule is dropped or bypassed. KaTeX's Size3 woff2 (about 3.6 KB) is under Vite's 4 KiB default today.
 */
export function findInlinedFonts(bundle: BundleLike): string[] {
  const found: string[] = [];
  for (const [fileName, out] of Object.entries(bundle)) {
    if (out.type !== "asset" || extname(fileName).toLowerCase() !== ".css")
      continue;
    const css = toBuffer(out.source).toString("utf8");
    const match = INLINED_FONT.exec(css);
    if (match) {
      found.push(
        `${fileName}: a webfont is inlined as a data: URI (${match[0].slice(0, -1)}); keep woff/woff2 out of assetsInlineLimit`,
      );
    }
  }
  return found;
}

export interface BundleBudget {
  /** Brotli bytes allowed for the initial JS set (entry + static-import closure). */
  initialJsBrotli: number;
  /** Brotli bytes allowed for the CSS the initial chunks reference. */
  initialCssBrotli: number;
}

export function checkBudget(
  sizes: BundleBudget,
  budget: BundleBudget,
): string[] {
  const msgs: string[] = [];
  if (sizes.initialJsBrotli > budget.initialJsBrotli) {
    msgs.push(
      `initial JS ${fmt(sizes.initialJsBrotli)} brotli exceeds the budget of ${fmt(budget.initialJsBrotli)} ` +
        `(+${fmt(sizes.initialJsBrotli - budget.initialJsBrotli)})`,
    );
  }
  if (sizes.initialCssBrotli > budget.initialCssBrotli) {
    msgs.push(
      `initial CSS ${fmt(sizes.initialCssBrotli)} brotli exceeds the budget of ${fmt(budget.initialCssBrotli)} ` +
        `(+${fmt(sizes.initialCssBrotli - budget.initialCssBrotli)})`,
    );
  }
  return msgs;
}

/**
 * Advisory: an initial total above `warnAtRatio` of its budget but still within it. Never a violation (the
 * plugin only warns); it flags that the next increase will fail the strict build. Over budget is
 * `checkBudget`'s job, so it is not repeated here.
 */
export function budgetHeadroomWarnings(
  sizes: BundleBudget,
  budget: BundleBudget,
  warnAtRatio = 0.98,
): string[] {
  const msgs: string[] = [];
  const check = (label: string, size: number, cap: number) => {
    if (size > cap * warnAtRatio && size <= cap) {
      msgs.push(
        `initial ${label} ${fmt(size)} brotli is ${((size / cap) * 100).toFixed(1)}% of the budget of ${fmt(cap)} ` +
          `(${fmt(cap - size)} left)`,
      );
    }
  };
  check("JS", sizes.initialJsBrotli, budget.initialJsBrotli);
  check("CSS", sizes.initialCssBrotli, budget.initialCssBrotli);
  return msgs;
}

// ── Reporting ────────────────────────────────────────────────────────────────────────────────────

export const fmt = (n: number): string => n.toLocaleString("en-US");

export const toBuffer = (input: Buffer | Uint8Array | string): Buffer =>
  typeof input === "string"
    ? Buffer.from(input, "utf8")
    : Buffer.isBuffer(input)
      ? input
      : Buffer.from(input);

export interface SizeRow {
  file: string;
  kind: "js" | "css";
  raw: number;
  gzip: number;
  br: number;
  initial: boolean;
}

export interface BundleReport {
  rows: SizeRow[];
  initial: InitialSet;
  totals: {
    initialJsRaw: number;
    initialJsBrotli: number;
    initialCssRaw: number;
    initialCssBrotli: number;
  };
  lazyViolations: string[];
  budgetViolations: string[];
  inlinedFonts: string[];
  /** `budgetHeadroomWarnings` over the totals; CI turns each entry into an annotation. */
  headroomWarnings: string[];
  budget?: BundleBudget;
  strict: boolean;
}

export function renderTable(report: BundleReport): string {
  const head = ["file", "raw", "gzip", "br", "initial?"];
  const body = report.rows.map((r) => [
    r.file,
    fmt(r.raw),
    fmt(r.gzip),
    fmt(r.br),
    r.initial ? "yes" : "",
  ]);
  const widths = head.map((h, i) =>
    Math.max(h.length, ...body.map((row) => row[i].length)),
  );
  const line = (cells: string[]): string =>
    cells
      .map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i])))
      .join(" | ");
  const out: string[] = [
    line(head),
    widths.map((w) => "-".repeat(w)).join("-+-"),
    ...body.map(line),
  ];
  const t = report.totals;
  out.push("");
  out.push(
    `initial JS : ${report.initial.chunks.length} chunk(s), ${fmt(t.initialJsRaw)} raw -> ${fmt(t.initialJsBrotli)} br` +
      (report.budget
        ? ` (budget ${fmt(report.budget.initialJsBrotli)} br)`
        : ""),
  );
  out.push(
    `initial CSS: ${report.initial.css.length} file(s), ${fmt(t.initialCssRaw)} raw -> ${fmt(t.initialCssBrotli)} br` +
      (report.budget
        ? ` (budget ${fmt(report.budget.initialCssBrotli)} br)`
        : ""),
  );
  return out.join("\n");
}
