/**
 * wiki-v2 issue 1032 — load modules in a FRESH node process and report what they loaded (test-only, `.testkit.ts`).
 *
 * jest's module registry is not node's, and a spec's own imports pollute it; the converter child and the engine are
 * plain node processes. So the child-safety and fitness specs load the modules under test in a new `node` with
 * ts-node's transpile-only register and tsconfig-paths — exactly how the real converter child is started from sources
 * (content-parse.service.ts `spawnContentParseChild`) — through `__fixtures__/module-probe/probe.cjs`.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const SERVER_SRC = path.resolve(__dirname, '..', '..');

export interface ProbeResult {
  ok: boolean;
  error?: string;
  /** Each load of a watched package: the request and the absolute file that required it. */
  loads: Array<{ request: string; parent: string | null }>;
  /** Every module file in the probe's require.cache, absolute. */
  files: string[];
}

/**
 * Require `entries` (paths relative to apps/server/src) in order in a fresh node; record loads of `watch` packages.
 * `env` is added to the probe's environment (a Nest module validates its configuration when it is loaded).
 */
export function probeModules(
  entries: readonly string[],
  watch: readonly string[],
  env: NodeJS.ProcessEnv = {},
): ProbeResult {
  const probe = path.join(__dirname, '__fixtures__', 'module-probe', 'probe.cjs');
  const arg = JSON.stringify({ entries: entries.map((e) => path.join(SERVER_SRC, e)), watch });
  const dir = mkdtempSync(path.join(os.tmpdir(), 'module-probe-'));
  const out = path.join(dir, 'report.json');
  try {
    const run = spawnSync(
      process.execPath,
      ['-r', require.resolve('ts-node/register/transpile-only'), '-r', require.resolve('tsconfig-paths/register'), probe, arg, out],
      {
        env: { ...process.env, ...env, TS_NODE_PROJECT: path.resolve(SERVER_SRC, '..', 'tsconfig.json') },
        encoding: 'utf8',
        timeout: 240_000,
      },
    );
    if (run.status !== 0) throw new Error(`module probe exited ${run.status}: ${String(run.stderr).slice(0, 2000)}`);
    const result = JSON.parse(readFileSync(out, 'utf8')) as ProbeResult;
    if (!result.ok) throw new Error(`module probe failed to load: ${result.error}`);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `file` relative to apps/server/src, POSIX-separated, or null when it is not under it (a package). */
export function serverRelative(file: string | null): string | null {
  if (!file) return null;
  const rel = path.relative(SERVER_SRC, file);
  return rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep).includes('node_modules')
    ? null
    : rel.split(path.sep).join('/');
}

/** The package a module file belongs to (`@scope/name` or `name`), from its last `node_modules` segment; else null. */
export function packageOf(file: string | null): string | null {
  if (!file) return null;
  const parts = file.split(path.sep);
  const at = parts.lastIndexOf('node_modules');
  if (at < 0 || at + 1 >= parts.length) return null;
  return parts[at + 1].startsWith('@') ? `${parts[at + 1]}/${parts[at + 2]}` : parts[at + 1];
}
