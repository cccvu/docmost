import { readFileSync } from 'node:fs';
import * as path from 'node:path';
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

/**
 * wiki-v2 #397: in the collab store path's upstream files, a logger call inside a `catch (err)` passes `err` only
 * through `storeErrorSummary`/`storeErrorTrace` (or `logStoreFailure`/`logPostStoreFailure`, which do). A raw `err`,
 * `{ err }` or `err.message` there reds this scan.
 */
describe('store-failure log sites use the content-free formatter (wiki-v2 #397)', () => {
  const srcRoot = path.resolve(__dirname, '../..');
  const FILES = ['collaboration/collaboration.handler.ts', 'collaboration/extensions/persistence.extension.ts'];
  /** Reasoned exemptions, `<file> <first words of the message>`. */
  const EXEMPT = new Map([
    [
      'collaboration/extensions/persistence.extension.ts jsonToText',
      "upstream's text extraction from the in-memory document: a converter error, never a database error",
    ],
  ]);

  /** The text between the bracket at `open` and its match (strings are not parsed: the sites hold balanced ones). */
  const balanced = (text: string, open: number): string => {
    const [o, c] = text[open] === '(' ? ['(', ')'] : ['{', '}'];
    let depth = 0;
    for (let i = open; i < text.length; i++) {
      if (text[i] === o) depth++;
      else if (text[i] === c && --depth === 0) return text.slice(open + 1, i);
    }
    throw new Error(`unbalanced ${o} at ${open}`);
  };

  /** Every logger call inside a `catch (<id>)` block that mentions <id>, and whether it mentions it raw. */
  const sitesIn = (source: string) => {
    const text = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); // comments log nothing
    return [...text.matchAll(/catch\s*\(\s*(\w+)\s*\)\s*\{/g)].flatMap((c) => {
      const id = c[1];
      const block = balanced(text, c.index! + c[0].length - 1);
      return [...block.matchAll(/\blogger\.(?:error|warn|log|debug|verbose|fatal)\(/g)].flatMap((l) => {
        const args = balanced(block, l.index! + l[0].length - 1);
        const mention = new RegExp(`\\b${id}\\b(?!\\s*:)`);
        if (!mention.test(args)) return [];
        const rest = args.replace(new RegExp(`\\bstoreError(?:Summary|Trace)\\(\\s*${id}\\s*\\)`, 'g'), '');
        const label = /['`]([^'`$]*)/.exec(args)?.[1].trim().split(/\s+/).slice(0, 5).join(' ') ?? '';
        return [{ label, raw: mention.test(rest) }];
      });
    });
  };
  const sites = FILES.flatMap((rel) =>
    sitesIn(readFileSync(path.join(srcRoot, rel), 'utf8')).map((s) => ({ ...s, key: `${rel} ${s.label}` })),
  );

  it('finds the known sites (anti-vacuity: the scan sees each one)', () => {
    expect(sites.map((s) => s.key)).toEqual([
      'collaboration/collaboration.handler.ts flushPageContent failed for',
      'collaboration/collaboration.handler.ts conditionalUpdatePageContent failed for',
      'collaboration/extensions/persistence.extension.ts jsonToText',
      'collaboration/extensions/persistence.extension.ts Failed to sync transclusions for',
      'collaboration/extensions/persistence.extension.ts Failed to sync transclusion references',
    ]);
  });

  it('every site passes the error only through the formatter', () => {
    expect(sites.filter((s) => s.raw && !EXEMPT.has(s.key)).map((s) => s.key)).toEqual([]);
  });

  it('the scan tells a formatted error from a raw one (self-test)', () => {
    const wrap = (call: string) => sitesIn(`try { x(); } catch (err) { ${call} }`).map((s) => s.raw);
    expect(wrap('this.logger.warn(`failed: ${storeErrorSummary(err)}`);')).toEqual([false]);
    expect(wrap("this.logger.error({ err: storeErrorTrace(err), pageId }, 'failed');")).toEqual([false]);
    expect(wrap("this.logger.warn('failed: ' + err?.['message']);")).toEqual([true]);
    expect(wrap("this.logger.error({ err, pageId }, 'failed');")).toEqual([true]);
    expect(wrap("this.logger.error({ err: storeErrorTrace(err), cause: err }, 'failed');")).toEqual([true]);
  });
});
