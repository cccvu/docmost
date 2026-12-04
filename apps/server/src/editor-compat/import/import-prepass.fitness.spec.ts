/**
 * wiki-v2 issue 1032 fitness function: no HTML parser on the engine's main thread for an import.
 *
 * Every DOM pass over an imported page (the bounded loader, the attachment pass, the formatters) runs in the converter
 * child process (the `import-format` / `import-attachments` ops). The engine side of the import — the services, the
 * controller, the processor, the service bridge's import helpers — must not load cheerio or any of its parser
 * packages: one that did would sooner or later be called there, with no deadline and no memory bound. Two checks:
 *
 *   1. RUNTIME, in a fresh node process (module-probe.testkit.ts): load every engine-side import module and record
 *      each load of a parser package with the file that required it. Allowed, and only these:
 *        - `parse5` from link-targets.ts: its Tokenizer only (lexing, no tree), for the candidate subset the engine
 *          sends the child (link-targets.ts, attachment-refs.ts), fed in slices; check 2 pins the import;
 *        - `parse5` from the `jsdom` package: the editor library's Markdown serializer (Turndown) loads jsdom, which
 *          loads parse5. Present before wiki-v2 issue 1032 and unrelated to imports (no import path calls it).
 *      And none of the child-only modules is loaded on the engine at all.
 *   2. STATIC, over every non-spec server source (TypeScript AST): only the child-side modules import a parser package;
 *      link-targets.ts imports exactly parse5's `Tokenizer`, `TokenizerMode` and two types from it.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import { readdirSync, readFileSync } from 'fs';
import { join, relative, resolve, sep } from 'path';
import * as ts from 'typescript';
import { packageOf, probeModules, serverRelative } from './module-probe.testkit';

jest.setTimeout(300_000);

/** The HTML parser packages (cheerio and everything it parses or selects with). */
const PARSERS = [
  'cheerio',
  'cheerio-select',
  'parse5',
  'parse5-htmlparser2-tree-adapter',
  'parse5-parser-stream',
  'htmlparser2',
  'domhandler',
  'domutils',
  'dom-serializer',
  'css-select',
];

/** The engine-side modules of the import (each loaded by the engine process, never by the converter child). */
const ENGINE_IMPORT_MODULES = [
  'integrations/import/import.module.ts',
  'integrations/import/import.controller.ts',
  'integrations/import/file-task.controller.ts',
  'integrations/import/services/import.service.ts',
  'integrations/import/services/file-import-task.service.ts',
  'integrations/import/services/import-attachment.service.ts',
  'integrations/import/processors/file-task.processor.ts',
  'service-bridge/service-page-import.service.ts',
];

/** The modules only the converter child loads (import-prepass.ts and what it alone needs). */
const CHILD_ONLY = [
  'editor-compat/import/import-prepass.ts',
  'editor-compat/import/bounded-html.ts',
  'editor-compat/import/attachment-rewrite.ts',
  'editor-compat/import/paragraph-unwrap.ts',
  'editor-compat/import/image-head.ts',
  'editor-compat/import/prepass-log.ts',
  'integrations/import/utils/import-formatter.ts',
  'integrations/import/utils/table-utils.ts',
];

/** Each allowed load of a parser package on the engine: the package, and who may require it. */
const ALLOWED_ENGINE_LOADS: Array<{ request: string; from: { file: string } | { pkg: string } }> = [
  { request: 'parse5', from: { file: 'editor-compat/import/link-targets.ts' } },
  { request: 'parse5', from: { pkg: 'jsdom' } },
];

const isAllowed = (load: { request: string; parent: string | null }): boolean =>
  ALLOWED_ENGINE_LOADS.some(
    (a) =>
      a.request === load.request &&
      ('file' in a.from ? serverRelative(load.parent) === a.from.file : packageOf(load.parent) === a.from.pkg),
  );

/** Placeholder configuration: the import module's graph validates it on load (nothing connects anywhere). */
const LOAD_ENV = {
  DATABASE_URL: 'postgres://probe:probe@127.0.0.1:1/probe',
  REDIS_URL: 'redis://127.0.0.1:1',
  APP_SECRET: 'p'.repeat(48),
  AUTHZ_MODE: 'native',
};

describe('wiki-v2 issue 1032: the engine-side import modules load no HTML parser (runtime, fresh process)', () => {
  const probe = probeModules(ENGINE_IMPORT_MODULES, PARSERS, LOAD_ENV);
  const loaded = probe.files.map(serverRelative).filter((f): f is string => f !== null);
  const show = (l: { request: string; parent: string | null }) =>
    `${l.request} <- ${serverRelative(l.parent) ?? packageOf(l.parent) ?? l.parent}`;

  it('loaded every engine-side module (not a vacuous probe)', () => {
    for (const m of ENGINE_IMPORT_MODULES) expect(loaded).toContain(m);
    expect(loaded).toContain('editor-compat/import/link-targets.ts');
  });

  it('every parser package load is an allowed one', () => {
    expect(probe.loads.filter((l) => !isAllowed(l)).map(show)).toEqual([]);
    // the tokenizer import is seen (the allowlist is not stale)
    expect(probe.loads.map(show)).toContain('parse5 <- editor-compat/import/link-targets.ts');
  });

  it('no child-only module is loaded on the engine', () => {
    expect(loaded.filter((f) => CHILD_ONLY.includes(f))).toEqual([]);
  });

  it('anti-vacuity: loading a child-side module records its parser load as NOT allowed', () => {
    const child = probeModules(['editor-compat/import/bounded-html.ts'], PARSERS);
    const offenders = child.loads.filter((l) => !isAllowed(l)).map(show);
    expect(offenders).toContain('cheerio <- editor-compat/import/bounded-html.ts');
    expect(offenders).toContain('parse5-htmlparser2-tree-adapter <- editor-compat/import/bounded-html.ts');
  });
});

// ───────────────────────────── static ─────────────────────────────

const SRC_ROOT = resolve(__dirname, '..', '..');

/** Who may import a parser package at all: the child-side modules, and link-targets.ts (the tokenizer, below). */
const PARSER_IMPORTERS = new Set([
  'editor-compat/import/bounded-html.ts',
  'editor-compat/import/attachment-rewrite.ts',
  'editor-compat/import/paragraph-unwrap.ts',
  'integrations/import/utils/import-formatter.ts',
  'integrations/import/utils/table-utils.ts',
  'editor-compat/import/link-targets.ts',
]);

/** What link-targets.ts may import from parse5: the tokenizer and its mode table (values), and two types. */
const TOKENIZER_IMPORTS = new Set(['Tokenizer', 'TokenizerMode', 'TokenHandler', 'Token']);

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

const parserPackage = (specifier: string): string | null => {
  const pkg = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
  return PARSERS.includes(pkg) ? pkg : null;
};

/** Every import, re-export, dynamic import or require of a parser package in `text`, with the names it imports. */
function parserImports(file: string, text: string): Array<{ pkg: string; names: string[] | '*' }> {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: Array<{ pkg: string; names: string[] | '*' }> = [];
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const pkg = parserPackage(node.moduleSpecifier.text);
      if (pkg) {
        let names: string[] | '*' = '*';
        const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
        if (ts.isImportDeclaration(node) && node.importClause?.name) names = '*';
        else if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
          names = bindings.elements.map((e) => (e.propertyName ?? e.name).text);
        }
        found.push({ pkg, names });
      }
    }
    if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
      const callee = node.expression;
      const isLoad = callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require');
      const pkg = isLoad ? parserPackage((node.arguments[0] as ts.StringLiteral).text) : null;
      if (pkg) found.push({ pkg, names: '*' });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe('wiki-v2 issue 1032: only the child-side modules import a parser package (static)', () => {
  const files = walk(SRC_ROOT, []);
  const imports = files.flatMap((file) =>
    parserImports(file, readFileSync(file, 'utf8')).map((i) => ({ ...i, file: relative(SRC_ROOT, file).split(sep).join('/') })),
  );

  it('scanned the server sources, and sees the known importers', () => {
    expect(files.length).toBeGreaterThan(500);
    expect(imports.map((i) => i.file)).toEqual(expect.arrayContaining(['editor-compat/import/bounded-html.ts', 'editor-compat/import/link-targets.ts']));
  });

  it('no other server code imports cheerio or its parsers', () => {
    expect(imports.filter((i) => !PARSER_IMPORTERS.has(i.file)).map((i) => `${i.file} -> ${i.pkg}`)).toEqual([]);
  });

  it('link-targets.ts imports only the tokenizer from parse5 (lexing, never a tree)', () => {
    const mine = imports.filter((i) => i.file === 'editor-compat/import/link-targets.ts');
    expect(mine.map((i) => i.pkg)).toEqual(['parse5']);
    for (const i of mine) {
      expect(i.names).not.toBe('*');
      expect((i.names as string[]).filter((n) => !TOKENIZER_IMPORTS.has(n))).toEqual([]);
    }
  });

  it('catches every shape of import (anti-vacuity)', () => {
    const shapes = [
      `import { load } from 'cheerio';`,
      `import * as cheerio from 'cheerio';`,
      `import cheerio from 'cheerio';`,
      `export { parse } from 'parse5';`,
      `const p = require('htmlparser2');`,
      `const c = await import('css-select');`,
      `import { selectAll } from 'css-select/lib/index';`,
    ];
    for (const s of shapes) expect(parserImports('probe.ts', s)).not.toEqual([]);
    expect(parserImports('probe.ts', `import { parse } from 'parse5';`)).toEqual([{ pkg: 'parse5', names: ['parse'] }]);
    expect(parserImports('probe.ts', `import { load } from 'js-yaml';`)).toEqual([]);
  });
});
