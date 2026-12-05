/**
 * wiki-v2 issue 1032 — names the engine and its converter child share. Fork-owned. A module of its own, with no imports,
 * so the engine side (content-parse.service.ts, converter-process.ts) can use them without ever loading the child's
 * parsers (content-parse.child.ts, content-parse.ops.ts, content-parse.worker.ts).
 */

/** The configured kernel data cap, in bytes: the child's boot canary checks it is in force. */
export const CONVERTER_DATA_CAP_ENV = 'CCC_CONVERTER_DATA_CAP_BYTES';

/** With `NODE_ENV=test`, registers the child's test-only ops. Never set in production (the launcher strips it). */
export const CONVERTER_TEST_OPS_ENV = 'CCC_CONVERTER_TEST_OPS';

/**
 * The import pre-pass ops, served by the lazily required `editor-compat/import/import-prepass` (content-parse.ops.ts):
 * the page's references, its attachment pass and its formatting (one bounded DOM pass each), and the export's
 * metadata file. Always import class (content-parse.service.ts `runChildOp`).
 */
export const IMPORT_OP_NAMES = ['import-refs', 'import-attachments', 'import-format', 'import-metadata'] as const;
export type ChildOpName = (typeof IMPORT_OP_NAMES)[number];
