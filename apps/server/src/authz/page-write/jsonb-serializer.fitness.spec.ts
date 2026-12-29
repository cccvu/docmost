/**
 * #1493 fitness function: every postgres.js pool the server creates sends jsonb through the number-budget serializer.
 *
 * Postgres reads a stored jsonb number back in full decimal, and the bound on that expansion lives in the driver's
 * jsonb serializer (`STORABLE_JSONB_TYPES`, jsonb-number-budget.ts). A new pool created without it would store an
 * unbounded value from every writer that uses it. This scans every non-spec server source with the TypeScript AST and
 * fails on a `postgres(...)` call (through any default or namespace import of `postgres`, or a `require`) whose
 * options do not spread `STORABLE_JSONB_TYPES` into `types`, outside the reasoned allowlist below. It also fails on any
 * production use of node-postgres (`pg`, `pg/…`, `pg-pool`) or Kysely's `PostgresDialect`, whose jsonb serialization
 * this serializer does not reach.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/authz …`).
 */
import { readdirSync, readFileSync } from 'fs';
import { join, relative, resolve, sep } from 'path';
import * as ts from 'typescript';

const SRC_ROOT = resolve(__dirname, '..', '..');

/** Pools that write no jsonb, so they need no serializer: how many calls, and why (paths relative to src). */
const ALLOWED: Record<string, number> = {
  'database/migrate.ts': 1, // the migration CLI: DDL and fixed data migrations, no user value
  'service-bridge/authz-change-feed.service.ts': 1, // the dedicated LISTEN connection: LISTEN only, writes nothing
};

const walk = (dir: string, out: string[]): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', '__fixtures__', 'ee'].includes(entry.name)) walk(full, out);
    } else if (/\.ts$/.test(entry.name) && !/\.(spec|testkit|d)\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
};

type Call = { file: string; line: number; ok: boolean };

const isPostgresModule = (n: ts.Node | undefined): boolean => !!n && ts.isStringLiteralLike(n) && n.text === 'postgres';

/** Whether a `postgres(url, options)` call's options literal has `types: { ..., ...STORABLE_JSONB_TYPES }`. */
const passesSerializer = (call: ts.CallExpression): boolean => {
  const options = call.arguments[1];
  if (!options || !ts.isObjectLiteralExpression(options)) return false;
  const types = options.properties.find(
    (p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'types',
  );
  if (!types || !ts.isObjectLiteralExpression(types.initializer)) return false;
  return types.initializer.properties.some(
    (p) => ts.isSpreadAssignment(p) && ts.isIdentifier(p.expression) && p.expression.text === 'STORABLE_JSONB_TYPES',
  );
};

/** Every postgres.js pool creation in `text`, and whether it passes the serializer. */
const poolsIn = (file: string, text: string): Call[] => {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names = new Set<string>(); // local names bound to the postgres.js factory (default or namespace import)
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !isPostgresModule(st.moduleSpecifier) || !st.importClause) continue;
    if (st.importClause.name) names.add(st.importClause.name.text);
    const nb = st.importClause.namedBindings;
    if (nb && ts.isNamespaceImport(nb)) names.add(nb.name.text);
    if (nb && ts.isNamedImports(nb)) for (const el of nb.elements) if ((el.propertyName ?? el.name).text === 'default') names.add(el.name.text);
  }
  const found: Call[] = [];
  const at = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const rel = relative(SRC_ROOT, file).split(sep).join('/');
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const base = ts.isPropertyAccessExpression(callee) && callee.name.text === 'default' ? callee.expression : callee;
      if (ts.isIdentifier(base) && names.has(base.text)) found.push({ file: rel, line: at(node), ok: passesSerializer(node) });
      // A require or dynamic import of postgres.js hides the factory from this check: always flagged.
      const loader = (ts.isIdentifier(callee) && callee.text === 'require') || callee.kind === ts.SyntaxKind.ImportKeyword;
      if (loader && isPostgresModule(node.arguments[0])) found.push({ file: rel, line: at(node), ok: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

const isNodePgModule = (n: ts.Node | undefined): boolean =>
  !!n && ts.isStringLiteralLike(n) && (n.text === 'pg' || n.text.startsWith('pg/') || n.text === 'pg-pool');

/** Every use in `text` of a Postgres client the serializer does not cover: node-postgres, or Kysely's PostgresDialect. */
const bypassesIn = (file: string, text: string): Array<{ file: string; line: number; what: string }> => {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const rel = relative(SRC_ROOT, file).split(sep).join('/');
  const found: Array<{ file: string; line: number; what: string }> = [];
  const at = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && isNodePgModule(node.moduleSpecifier)) {
      found.push({ file: rel, line: at(node), what: 'pg' });
    } else if (ts.isExternalModuleReference(node) && isNodePgModule(node.expression)) {
      found.push({ file: rel, line: at(node), what: 'pg' });
    } else if (ts.isCallExpression(node)) {
      const loader = (ts.isIdentifier(node.expression) && node.expression.text === 'require') || node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (loader && isNodePgModule(node.arguments[0])) found.push({ file: rel, line: at(node), what: 'pg' });
    } else if (ts.isIdentifier(node) && node.text === 'PostgresDialect') {
      found.push({ file: rel, line: at(node), what: 'PostgresDialect' });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

describe('no production Postgres client bypasses the number-budget serializer (#1493)', () => {
  it('no non-spec server source uses node-postgres or Kysely PostgresDialect', () => {
    expect(walk(SRC_ROOT, []).flatMap((f) => bypassesIn(f, readFileSync(f, 'utf8')))).toEqual([]);
  });

  it('is not vacuous: it flags each shape, and only those (#148)', () => {
    const whats = (src: string) => bypassesIn(join(SRC_ROOT, 'x.ts'), src).map((b) => b.what);
    expect(whats(`import { Pool } from 'pg';`)).toEqual(['pg']);
    expect(whats(`import * as pg from 'pg';`)).toEqual(['pg']);
    expect(whats(`import pg from 'pg';`)).toEqual(['pg']);
    expect(whats(`import Pool from 'pg-pool';`)).toEqual(['pg']);
    expect(whats(`import { Client } from 'pg/lib/client';`)).toEqual(['pg']);
    expect(whats(`export { Pool } from 'pg';`)).toEqual(['pg']);
    expect(whats(`import pg = require('pg');`)).toEqual(['pg']);
    expect(whats(`const pg = require('pg');`)).toEqual(['pg']);
    expect(whats(`const pg = await import('pg');`)).toEqual(['pg']);
    expect(whats(`import { PostgresDialect } from 'kysely';`)).toEqual(['PostgresDialect']);
    expect(whats(`import * as k from 'kysely';\nnew k.PostgresDialect({ pool });`)).toEqual(['PostgresDialect']);
    // Not a bypass: postgres.js, its Kysely dialect, other modules named like pg, and mentions in comments or strings.
    expect(
      whats(
        `import postgres from 'postgres';\nimport { PostgresJSDialect } from 'kysely-postgres-js';\nimport x from 'pgx';\n` +
          `import y from 'pg-format';\n// import { Pool } from 'pg'; PostgresDialect\nconst s = "require('pg') PostgresDialect";`,
      ),
    ).toEqual([]);
  });
});

describe('every postgres.js pool sends jsonb through the number-budget serializer (#1493)', () => {
  const pools = walk(SRC_ROOT, []).flatMap((f) => poolsIn(f, readFileSync(f, 'utf8')));

  it('finds the production pool (database.module.ts) and it passes STORABLE_JSONB_TYPES', () => {
    expect(pools.filter((p) => p.file === 'database/database.module.ts')).toEqual([
      { file: 'database/database.module.ts', line: expect.any(Number), ok: true },
    ]);
  });

  it('every other pool passes it too, or is in the reasoned allowlist', () => {
    expect(pools.filter((p) => !p.ok && !(p.file in ALLOWED))).toEqual([]);
  });

  it('the allowlist is not stale: each entry still creates exactly that many pools', () => {
    const counts: Record<string, number> = {};
    for (const p of pools) if (p.file in ALLOWED) counts[p.file] = (counts[p.file] ?? 0) + 1;
    expect(counts).toEqual(ALLOWED);
  });

  it('is not vacuous: it flags a pool without the serializer, under any import shape (#148)', () => {
    const verdicts = (src: string) => poolsIn(join(SRC_ROOT, 'x.ts'), src).map((p) => p.ok);
    const good = `postgres(url, { max: 1, types: { bigint: b, ...STORABLE_JSONB_TYPES } })`;
    expect(verdicts(`import * as postgres from 'postgres';\n${good};`)).toEqual([true]);
    expect(verdicts(`import * as postgres from 'postgres';\npostgres(url, { max: 1 });`)).toEqual([false]);
    expect(verdicts(`import * as postgres from 'postgres';\npostgres(url);`)).toEqual([false]);
    expect(verdicts(`import * as postgres from 'postgres';\npostgres(url, { types: { bigint: b } });`)).toEqual([false]);
    expect(verdicts(`import * as postgres from 'postgres';\npostgres(url, { types: { ...OTHER } });`)).toEqual([false]);
    expect(verdicts(`import * as postgres from 'postgres';\npostgres(url, opts);`)).toEqual([false]);
    expect(verdicts(`import pg from 'postgres';\npg(url, {});`)).toEqual([false]);
    expect(verdicts(`import { default as pg } from 'postgres';\npg(url, {});`)).toEqual([false]);
    expect(verdicts(`import * as pg from 'postgres';\npg.default(url, {});`)).toEqual([false]);
    expect(verdicts(`const pg = require('postgres');`)).toEqual([false]);
    expect(verdicts(`const pg = await import('postgres');`)).toEqual([false]);
    // Not a pool: a named import, another module's default, a call in a comment or a string.
    expect(verdicts(`import { PostgresError } from 'postgres';\nimport postgres from 'other';\npostgres(url);\n// postgres(url)\nconst s = 'postgres(url)';`)).toEqual([]);
  });
});
