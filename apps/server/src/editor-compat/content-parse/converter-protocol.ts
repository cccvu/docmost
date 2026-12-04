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
 * The ops a lazily required child module serves (content-parse.ops.ts `OPTIONAL_OP_MODULES`): the import pre-pass,
 * one bounded DOM pass each. Always import class (content-parse.service.ts `runChildOp`).
 */
export const IMPORT_OP_NAMES = ['import-attachments', 'import-format'] as const;
export type ChildOpName = (typeof IMPORT_OP_NAMES)[number];
