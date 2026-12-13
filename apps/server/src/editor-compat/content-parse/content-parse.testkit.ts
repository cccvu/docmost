/**
 * wiki-v2 issue 1032 — shared spec helpers for the converter pool: the scripted fixture child (`__fixtures__/
 * scripted.child.cjs`), started through the REAL launcher (bash + ulimit + exec + IPC), so every pool spec exercises
 * the production process plumbing while the fixture decides how each request behaves. Test-only (`.testkit.ts`).
 */
import type { ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { convertOnBehalfOf, type SpawnConverter, userConversionKey } from './content-parse.service';
import { launchConverter } from './converter-process';

/**
 * wiki-v2 issue 1105: run `fn` with its conversions taken as the human `userId` (`convertOnBehalfOf`), as a request's
 * import runs as its actor. The pool refuses import-class work under the shared `background` key, which is what a spec
 * with no request context would otherwise convert as.
 */
export function withImporter<T>(fn: () => Promise<T>, userId = 'test-importer'): Promise<T> {
  return convertOnBehalfOf(userConversionKey(userId), fn);
}

export const FIXTURE_CHILD = path.join(__dirname, '__fixtures__', 'scripted.child.cjs');

/**
 * A spawner of fixture children, and the children it started. `mode` is the fixture's start-up behavior; a list gives
 * each successive child its own (the last one repeats).
 */
export function fixtureSpawner(mode: string | string[] = 'normal'): { spawn: SpawnConverter; spawned: ChildProcess[] } {
  const spawned: ChildProcess[] = [];
  const modes = Array.isArray(mode) ? mode : [mode];
  const spawn: SpawnConverter = ({ memoryMb, dataCapMb, env }) => {
    const proc = launchConverter({
      entry: FIXTURE_CHILD,
      memoryMb,
      dataCapMb,
      env: { ...env, FIXTURE_MODE: modes[Math.min(spawned.length, modes.length - 1)] },
    });
    spawned.push(proc);
    return proc;
  };
  return { spawn, spawned };
}

/** Resolves once `proc` has exited (at once if it already has). */
export function exitOf(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => proc.once('exit', () => resolve()));
}

/**
 * The limits a spec of the pre-#1032 mechanisms runs with: no hot spare (the #716 reload path those specs pin), no
 * exit cooldown and no import breaker (they test other mechanisms, and reuse a principal after its op killed the
 * converter).
 */
export const NO_SPARE_NO_BREAKERS = {
  dataCapMb: 1536,
  spareChildren: 0,
  exitCooldownMs: 0,
  exitStrikes: 3,
  importBreakerPrincipals: 1_000_000,
  importBreakerWindowMs: 600_000,
} as const;
