/**
 * CCC fork integration — NOT upstream Docmost code (wiki-v2 #397).
 *
 * A content-free rendering of an error from the collab store path, for logs. A postgres.js `PostgresError` copies
 * every server field onto the error (`detail`, `where`, `hint`, …: a constraint or cast failure echoes row values
 * there) and carries the bound `parameters` (the page content and its Yjs state); its `message`, and so the first
 * line of its `stack`, can echo an input value too (22P02 `invalid input syntax for type uuid: "…"`). So a
 * PostgresError is rendered from an allowlist: its name, SQLSTATE, severity and routine, the schema, table, column
 * and constraint names (DDL identifiers, never row data), and the stack's frames without their first line. Any
 * other error keeps `name: message` and its stack: those come from our code, the network or the driver.
 * Never pass the raw error to a logger next to these strings: a structured logger serializes its fields.
 */
import { PostgresError } from 'postgres';

const PG_FIELDS = ['severity', 'routine', 'schema_name', 'table_name', 'column_name', 'constraint_name'] as const;
/** A server field is printed only if it looks like an identifier or a code; anything else prints `?`. */
const IDENTIFIER = /^[A-Za-z0-9_.$ -]{1,128}$/;
const FRAME = /^\s+at \S.*$/;

function isPostgresError(err: unknown): err is PostgresError {
  return err instanceof PostgresError || (err instanceof Error && err.name === 'PostgresError');
}

function field(value: unknown): string {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : '?';
}

/** One line: `PostgresError [22P02] severity=ERROR …` for a PostgresError, else `name: message`. */
export function storeErrorSummary(err: unknown): string {
  if (isPostgresError(err)) {
    const e = err as unknown as Record<string, unknown>;
    const parts = PG_FIELDS.filter((k) => e[k] !== undefined).map((k) => `${k}=${field(e[k])}`);
    return [`PostgresError [${field(e.code)}]`, ...parts].join(' ');
  }
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return `non-Error value (${typeof err})`;
}

/**
 * The summary, then the stack's frames. For a PostgresError a frame is kept only after the stack's first line was
 * matched exactly (`name: message`), so no part of the message can pass as a frame; unmatched, no frames.
 */
export function storeErrorTrace(err: unknown): string {
  const summary = storeErrorSummary(err);
  if (!(err instanceof Error) || typeof err.stack !== 'string') return summary;
  if (!isPostgresError(err)) return err.stack;
  const head = [`${err.name}: ${err.message}`, `Error: ${err.message}`].find((h) => err.stack!.startsWith(`${h}\n`));
  if (head === undefined) return summary;
  const frames = err.stack
    .slice(head.length + 1)
    .split('\n')
    .filter((line) => FRAME.test(line));
  return [summary, ...frames].join('\n');
}
