/**
 * wiki-v2 issue 1032 — the converter child's op table. Fork-owned; loaded ONLY in the converter child process
 * (content-parse.child.ts), never on the engine's main thread.
 *
 * Every request the parent sends names an `op`; the child dispatches it through this table and answers with one
 * reply. Three kinds of op:
 *   - the built-in conversions (`to-json`, `markdown-to-html`, `serialize`: content-parse.worker.ts);
 *   - ops served by a module required lazily on first use (`OPTIONAL_OP_MODULES`): the import pre-pass ops
 *     (`import-attachments`, `import-format`) live in `editor-compat/import/import-prepass`, which exports
 *     `IMPORT_PREPASS_OPS: Partial<Record<ChildOpName, ChildOpHandler>>`. While that module does not exist (or does not
 *     register the op), the op answers `{ ok: false, reason: 'invalid' }`, never an abnormal exit;
 *   - test-only ops that make the child die in a chosen way (`TEST_OPS`), registered only when BOTH `NODE_ENV` is
 *     `test` AND `CCC_CONVERTER_TEST_OPS` is `1` (`testOpsEnabled`; the launcher also strips the flag outside tests).
 *
 * A handler returns a reply without its id, or throws: a thrown error is classified like a conversion's
 * (`classifyThrown`: stack overflow → depth, an over-long string → chars, a refused allocation → memory, else invalid).
 */
import * as path from 'node:path';
import {
  classifyThrown,
  convertRequest,
  type OpResult,
  type ParseReply,
  type ParseRequest,
} from './content-parse.worker';
import { type ChildOpName, CONVERTER_TEST_OPS_ENV, IMPORT_OP_NAMES } from './converter-protocol';

/** One op: the request (with its id) in, a reply without the id out. May throw (classified, see above). */
export type ChildOpHandler = (req: ParseRequest) => Promise<OpResult> | OpResult;

/** The ops served by a lazily required module, the module's path (no extension: `.js` in dist, `.ts` under ts-node), and its export. */
export interface OptionalOpModule {
  ops: readonly ChildOpName[];
  modulePath: string;
  exportName: string;
}

/**
 * wiki-v2 issue 1032: the import pre-pass ops (`IMPORT_OP_NAMES`), one bounded DOM pass each, served by
 * `editor-compat/import/import-prepass`'s `IMPORT_PREPASS_OPS` export.
 */
export const IMPORT_PREPASS_MODULE: OptionalOpModule = {
  ops: IMPORT_OP_NAMES,
  modulePath: path.join(__dirname, '..', 'import', 'import-prepass'),
  exportName: 'IMPORT_PREPASS_OPS',
};
export const OPTIONAL_OP_MODULES: readonly OptionalOpModule[] = [IMPORT_PREPASS_MODULE];

/** The test-only op names (see `TEST_OPS`). */
export const TEST_OP_NAMES = ['test-heap-limit', 'test-native-spike', 'test-hang', 'test-exit'] as const;

/** Whether the test-only ops are registered: both gates, or none. */
export function testOpsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === 'test' && env[CONVERTER_TEST_OPS_ENV] === '1';
}

/**
 * Ops that make the child die in a chosen way, for the isolation specs (content-parse.child-process.real.spec.ts).
 * Never registered in production (`testOpsEnabled`).
 */
const TEST_OPS: Record<(typeof TEST_OP_NAMES)[number], ChildOpHandler> = {
  // V8's heap cap: an ordinary heap-limit exit, a fatal V8 error in this child only.
  'test-heap-limit': () => {
    const hoard: unknown[] = [];
    for (;;) hoard.push(new Array(1e6).fill(Math.random()));
  },
  // Native memory past the kernel data cap: an ArrayBuffer allocation the cap refuses (→ `memory`) or a fatal abort.
  'test-native-spike': () => {
    const hoard: Uint8Array[] = [];
    for (;;) {
      const chunk = new Uint8Array(64 * 1024 * 1024);
      chunk.fill(1);
      hoard.push(chunk);
    }
  },
  // A synchronous loop only the deadline's SIGKILL ends.
  'test-hang': () => {
    for (;;);
  },
  // An exit that is not about memory.
  'test-exit': () => {
    process.exit(3);
  },
};

/**
 * One lazily required module's ops: the module is required on the first request for any of them, once. A module that
 * is absent (or fails to load, or does not export the op) answers `invalid` for its ops.
 */
export function lazyModuleOps(
  mod: OptionalOpModule,
  load: (modulePath: string) => unknown,
  report: (line: string) => void,
): Record<string, ChildOpHandler> {
  let table: Partial<Record<string, ChildOpHandler>> | null | undefined;
  const resolve = (): Partial<Record<string, ChildOpHandler>> | null => {
    if (table !== undefined) return table;
    try {
      const exported = (load(mod.modulePath) as Record<string, unknown> | null)?.[mod.exportName];
      table = exported && typeof exported === 'object' ? (exported as Partial<Record<string, ChildOpHandler>>) : null;
      if (!table) report(`CONVERTER_OP_MODULE_INVALID module=${path.basename(mod.modulePath)} export=${mod.exportName}`);
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'error';
      report(`CONVERTER_OP_MODULE_MISSING module=${path.basename(mod.modulePath)} code=${code}`);
      table = null;
    }
    return table;
  };
  const handlers: Record<string, ChildOpHandler> = {};
  for (const op of mod.ops) {
    handlers[op] = (req) => {
      const handler = resolve()?.[op];
      if (typeof handler !== 'function') return { ok: false, reason: 'invalid' };
      return handler(req);
    };
  }
  return handlers;
}

/** The child's op table for this environment. `load` and `report` are injectable for the specs. */
export function childOps(
  env: NodeJS.ProcessEnv,
  // A lazy, optional module: required on first use only, never at load (it may not exist yet).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  load: (modulePath: string) => unknown = (p) => require(p),
  report: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Record<string, ChildOpHandler> {
  const ops: Record<string, ChildOpHandler> = {
    'to-json': convertRequest,
    'markdown-to-html': convertRequest,
    serialize: convertRequest,
  };
  for (const mod of OPTIONAL_OP_MODULES) Object.assign(ops, lazyModuleOps(mod, load, report));
  if (testOpsEnabled(env)) Object.assign(ops, TEST_OPS);
  return ops;
}

/** Answer one request from the table: an unknown op is `invalid`; a thrown error is classified. Never throws. */
export async function dispatch(ops: Record<string, ChildOpHandler>, req: ParseRequest): Promise<ParseReply> {
  const op = (req as { op?: unknown }).op;
  const handler = typeof op === 'string' && Object.prototype.hasOwnProperty.call(ops, op) ? ops[op] : undefined;
  if (!handler) return { id: req.id, ok: false, reason: 'invalid' };
  try {
    return { ...(await handler(req)), id: req.id } as ParseReply;
  } catch (err) {
    return { ...classifyThrown(err), id: req.id } as ParseReply;
  }
}
