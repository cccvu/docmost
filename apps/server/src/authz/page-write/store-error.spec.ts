import { PostgresError } from 'postgres';
import { logPostStoreFailure, logStoreFailure } from './collab-drift-log';
import { storeErrorSummary, storeErrorTrace } from './store-error';

/**
 * wiki-v2 #397: a store failure is logged without page content. The error below is built the way postgres.js 3.4.8
 * builds one for a failed query (errors.js `postgres()`, connection.js `queryError`): the server's fields copied
 * onto it, the message echoing the input, and the query, its parameters and args attached non-enumerable.
 */
const CONTENT = ['CONTENT-IN-MESSAGE', 'CONTENT-IN-DETAIL', 'CONTENT-IN-WHERE', 'CONTENT-IN-HINT', 'CONTENT-IN-PARAMS'];

function failedQueryError(message = `invalid input syntax for type uuid: "${CONTENT[0]}"`): PostgresError {
  const err = new PostgresError({
    severity_local: 'ERROR',
    severity: 'ERROR',
    code: '22P02',
    message,
    detail: `Failing row contains (${CONTENT[1]}).`,
    where: `unnamed portal parameter $2 = '${CONTENT[2]}'`,
    hint: CONTENT[3],
    schema_name: 'public',
    table_name: 'pages',
    column_name: 'content',
    constraint_name: 'pages_pkey',
    file: 'uuid.c',
    line: '133',
    routine: 'string_to_uuid',
  } as never);
  Error.captureStackTrace(err, failedQueryError);
  Object.defineProperties(err, {
    stack: { value: `${err.stack}\n    at PersistenceExtension.onStoreDocument (persistence.extension.ts:290:7)` },
    query: { value: 'update "pages" set "content" = $1, "ydoc" = $2 where "id" = $3' },
    parameters: { value: [`{"type":"doc","text":"${CONTENT[4]}"}`, Buffer.from(CONTENT[4]), 'id'] },
    args: { value: [CONTENT[4]] },
  });
  return err;
}

/** What a logger could write for one argument: a string as is, an error with EVERY own property (debug mode). */
function serialized(arg: unknown): string {
  if (!(arg instanceof Error)) return typeof arg === 'string' ? arg : JSON.stringify(arg);
  const all: Record<string, unknown> = { message: arg.message, stack: arg.stack };
  for (const k of Object.getOwnPropertyNames(arg)) all[k] = (arg as unknown as Record<string, unknown>)[k];
  return JSON.stringify(all, (_k, v) => (Buffer.isBuffer(v) ? v.toString('utf8') : v));
}

describe('content-free store-failure logs (wiki-v2 #397)', () => {
  it('the error under test does carry the content (anti-vacuity)', () => {
    const raw = serialized(failedQueryError());
    for (const c of CONTENT) expect(raw).toContain(c);
  });

  it.each([
    ['logStoreFailure', (logger: never, err: unknown) => logStoreFailure(logger, 'page-1', err)],
    [
      'logPostStoreFailure',
      (logger: never, err: unknown) => logPostStoreFailure(logger, 'contributors', 'page-1', err),
    ],
  ])('%s writes no content fragment, only strings', (_name, log) => {
    const logger = { warn: jest.fn(), error: jest.fn() };
    log(logger as never, failedQueryError());
    expect(logger.error).toHaveBeenCalledTimes(1);
    const args = logger.error.mock.calls[0] as unknown[];
    const line = args.map(serialized).join('\n');
    for (const c of CONTENT) expect(line).not.toContain(c);
    for (const a of args) expect(typeof a).toBe('string');
    // What is kept: the SQLSTATE, the DDL names, and the frames.
    expect(line).toContain('PostgresError [22P02] severity=ERROR routine=string_to_uuid schema_name=public');
    expect(line).toContain('table_name=pages column_name=content constraint_name=pages_pkey');
    expect(line).toContain('at PersistenceExtension.onStoreDocument (persistence.extension.ts:290:7)');
  });

  it('a multi-line message cannot pass content off as a frame', () => {
    const err = failedQueryError(`bad value "${CONTENT[0]}"\n    at ${CONTENT[1]} (x.ts:1:1)`);
    const trace = storeErrorTrace(err);
    expect(trace).not.toContain(CONTENT[0]);
    expect(trace).not.toContain(CONTENT[1]);
    expect(trace).toContain('at PersistenceExtension.onStoreDocument');
  });

  it('a stack whose first line is not `name: message` keeps no frames', () => {
    const err = failedQueryError();
    Object.defineProperty(err, 'stack', { value: `Something else ${CONTENT[0]}\n    at ${CONTENT[1]} (x.ts:1:1)` });
    expect(storeErrorTrace(err)).toBe(storeErrorSummary(err));
  });

  it('a server field that is not an identifier prints as ?', () => {
    const err = failedQueryError();
    (err as unknown as Record<string, unknown>).table_name = `pages"; ${CONTENT[0]}`;
    expect(storeErrorSummary(err)).toContain('table_name=?');
  });

  it('any other error keeps its message and stack; a thrown non-Error prints its type only', () => {
    const err = new Error('connect ECONNREFUSED 10.0.0.5:5432');
    expect(storeErrorTrace(err)).toBe(err.stack);
    expect(storeErrorSummary(err)).toBe('Error: connect ECONNREFUSED 10.0.0.5:5432');
    expect(storeErrorTrace(`raw ${CONTENT[0]}`)).toBe('non-Error value (string)');
  });
});
