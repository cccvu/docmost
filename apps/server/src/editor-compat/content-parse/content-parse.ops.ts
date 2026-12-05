/**
 * wiki-v2 issue 1032 — the converter child's op table. Fork-owned; loaded ONLY in the converter child process
 * (content-parse.child.ts), never on the engine's main thread.
 *
 * Every request the parent sends names an `op`; the child dispatches it through this table and answers with one
 * reply. Three kinds of op:
 *   - the built-in conversions (`to-json`, `markdown-to-html`, `serialize`: content-parse.worker.ts);
 *   - the import pre-pass ops (`IMPORT_OP_NAMES`), served by `editor-compat/import/import-prepass`, required on the
 *     first import op (a plain lazy require: edits never load the importers' DOM code). If it cannot be loaded, every
 *     import op answers `{ ok: false, reason: 'unavailable' }` (the engine's logged 503), never an abnormal exit;
 *   - test-only ops that make the child die in a chosen way (content-parse.test-ops.ts), required and registered only
 *     when BOTH `NODE_ENV` is `test` AND `CCC_CONVERTER_TEST_OPS` is `1` (`testOpsEnabled`; the launcher also strips
 *     the flag outside tests).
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
import { CONVERTER_TEST_OPS_ENV, IMPORT_OP_NAMES } from './converter-protocol';

/** One op: the request (with its id) in, a reply without the id out. May throw (classified, see above). */
export type ChildOpHandler = (req: ParseRequest) => Promise<OpResult> | OpResult;

/** The import pre-pass module (no extension: `.js` in dist, `.ts` under ts-node), and the op table it exports. */
export const IMPORT_PREPASS_PATH = path.join(__dirname, '..', 'import', 'import-prepass');
const IMPORT_PREPASS_EXPORT = 'IMPORT_PREPASS_OPS';

/** The test-only op names (content-parse.test-ops.ts). */
export const TEST_OP_NAMES = ['test-heap-limit', 'test-native-spike', 'test-hang', 'test-exit'] as const;

/** Whether the test-only ops are registered: both gates, or none. */
export function testOpsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === 'test' && env[CONVERTER_TEST_OPS_ENV] === '1';
}

/**
 * The import ops: `import-prepass` is required on the first of them, once. A module that fails to load, or lacks the
 * op, answers `unavailable` (reported once on stderr, which the engine reads).
 */
function importOps(load: (modulePath: string) => unknown, report: (line: string) => void): Record<string, ChildOpHandler> {
  let table: Partial<Record<string, ChildOpHandler>> | null | undefined;
  const resolve = (): Partial<Record<string, ChildOpHandler>> | null => {
    if (table !== undefined) return table;
    try {
      const exported = (load(IMPORT_PREPASS_PATH) as Record<string, unknown> | null)?.[IMPORT_PREPASS_EXPORT];
      table = exported && typeof exported === 'object' ? (exported as Partial<Record<string, ChildOpHandler>>) : null;
      if (!table) report(`CONVERTER_OP_MODULE_INVALID module=import-prepass export=${IMPORT_PREPASS_EXPORT}`);
    } catch (err) {
      report(`CONVERTER_OP_MODULE_MISSING module=import-prepass code=${(err as { code?: string }).code ?? 'error'}`);
      table = null;
    }
    return table;
  };
  const handlers: Record<string, ChildOpHandler> = {};
  for (const op of IMPORT_OP_NAMES) {
    handlers[op] = (req) => {
      const handler = resolve()?.[op];
      if (typeof handler !== 'function') return { ok: false, reason: 'unavailable' };
      return handler(req);
    };
  }
  return handlers;
}

/** The child's op table for this environment. `load` and `report` are injectable for the specs. */
export function childOps(
  env: NodeJS.ProcessEnv,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  load: (modulePath: string) => unknown = (p) => require(p),
  report: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Record<string, ChildOpHandler> {
  const ops: Record<string, ChildOpHandler> = {
    'to-json': convertRequest,
    'markdown-to-html': convertRequest,
    serialize: convertRequest,
    ...importOps(load, report),
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  if (testOpsEnabled(env)) Object.assign(ops, require('./content-parse.test-ops').TEST_OPS);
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
