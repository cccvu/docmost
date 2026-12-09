/**
 * wiki-v2 issue 1032 fitness function: no HTML parser on the engine for an import; only the converter child loads one.
 *
 * Every pass over an imported page's HTML (the bounded loader, the reference read, the attachment pass, the
 * formatters, the metadata read, the page build) runs in the converter child process (the `import-refs` /
 * `import-attachments` / `import-format` / `import-metadata` ops and the conversions), under its deadline and memory
 * caps. A parser the engine loaded would sooner or later be called there, with neither. Two checks:
 *
 *   1. RUNTIME, in a fresh node process (module-probe.testkit.ts): load every engine-side import module and record
 *      each load of a parser package with the file that required it. Allowed, and only this one:
 *        - `parse5` from the `jsdom` package: the editor library's Markdown serializer (Turndown) loads jsdom, which
 *          loads parse5. Present before wiki-v2 issue 1032 and unrelated to imports (no import path calls it).
 *      And none of the child-only modules is loaded on the engine at all.
 *   2. STATIC, over every non-spec server source (TypeScript AST, so comments and strings do not count):
 *        a. a parser package (`STATIC_PARSERS`) is imported only by a `CHILD_ONLY` module, or by an entry of
 *           `ENGINE_PARSER_IMPORTS`, which names exactly what that engine-side file may import and why;
 *        b. a `CHILD_ONLY` module is imported only by another `CHILD_ONLY` module (the child entry requires the import
 *           pre-pass lazily, by path, in the child). So nothing the engine loads reaches a parser through them.
 *      Type-only imports are erased at compile time and load nothing: they never count. Every list entry must name a
 *      file that exists (and an `ENGINE_PARSER_IMPORTS` entry one that still imports its parser), so a removed module
 *      fails here until its line is deleted. To add a child-side module, add it to `CHILD_ONLY`.
 *
 *   3. STATIC, `ee/` included: happy-dom is imported only by `generateJSON.ts` (child-only modules included), and
 *      every `new` of a happy-dom value is the one inside `createNetworkIsolatedWindow`, the window that cannot make a
 *      network request.
 *
 * Run in CI via the `docmost-authz` job's jest glob (`… src/editor-compat …`).
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import { dirname, join, relative, resolve, sep } from 'path';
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

/** The static rule also covers the DOM implementations (the runtime probe allows jsdom's own parse5 load). */
const STATIC_PARSERS = [...PARSERS, 'happy-dom', 'jsdom', 'linkedom'];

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
  // the engine halves of the import ops
  'editor-compat/import/attachment-engine.ts',
  'editor-compat/import/import-format-engine.ts',
  'editor-compat/import/metadata-engine.ts',
  'editor-compat/import/import-replies.ts',
  'editor-compat/import/key-filter.ts',
  // wiki-v2 #1051: the zip import's page spill and its authz re-check (the conversion phase holds no transaction)
  'editor-compat/import/import-page-spill.ts',
  'editor-compat/import/import-authz-recheck.ts',
];

/** The modules only the converter child loads (paths relative to apps/server/src). One line each: edit freely. */
const CHILD_ONLY = [
  // The child entry, its op table, the test-only ops and the conversions (content-parse.child.ts is what the child
  // process starts).
  'editor-compat/content-parse/content-parse.child.ts',
  'editor-compat/content-parse/content-parse.ops.ts',
  'editor-compat/content-parse/content-parse.test-ops.ts',
  'editor-compat/content-parse/content-parse.worker.ts',
  // The import pre-pass (`IMPORT_PREPASS_OPS`, required lazily by content-parse.ops.ts) and what it alone needs.
  'editor-compat/import/import-prepass.ts',
  'editor-compat/import/bounded-html.ts',
  'editor-compat/import/attachment-rewrite.ts',
  'editor-compat/import/paragraph-unwrap.ts',
  'editor-compat/import/notion-todo.ts',
  'editor-compat/import/import-anchors.ts',
  'editor-compat/import/internal-link-path.ts',
  'editor-compat/import/image-head.ts',
  'editor-compat/import/import-refs.ts',
  'editor-compat/import/import-metadata.ts',
  'editor-compat/import/import-page.ts',
  'integrations/import/utils/import-formatter.ts',
  'integrations/import/utils/table-utils.ts',
];

/** Each allowed load of a parser package on the engine: the package, and who may require it. */
const ALLOWED_ENGINE_LOADS: Array<{ request: string; from: { file: string } | { pkg: string } }> = [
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
  });

  it('every parser package load is an allowed one', () => {
    expect(probe.loads.filter((l) => !isAllowed(l)).map(show)).toEqual([]);
    // no parser package is required by fork or upstream server code at all on the engine
    expect(probe.loads.filter((l) => serverRelative(l.parent) !== null).map(show)).toEqual([]);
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

/** Engine-side files that may import a parser package anyway: the package, exactly which names, and why. */
const ENGINE_PARSER_IMPORTS: Record<string, { pkg: string; names: readonly string[]; why: string }> = {
  'common/helpers/prosemirror/html/generateJSON.ts': {
    pkg: 'happy-dom',
    names: ['Window', 'IFetchInterceptor', 'IOptionalBrowserSettings'],
    why: 'the converter DOM; loaded on the engine through collaboration.util, called only in the child (content-parse.fitness.spec.ts pins every call)',
  },
};

const SRC_ROOT = resolve(__dirname, '..', '..');
const rel = (abs: string): string => relative(SRC_ROOT, abs).split(sep).join('/');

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
  return STATIC_PARSERS.includes(pkg) ? pkg : null;
};

/** The server source a specifier names (relative, `src/…` or a tsconfig `@docmost/…` alias), or null. */
function resolveLocal(fromFile: string, specifier: string): string | null {
  let base: string | null = null;
  if (specifier.startsWith('.')) base = resolve(dirname(fromFile), specifier);
  else if (specifier.startsWith('src/')) base = resolve(SRC_ROOT, specifier.slice('src/'.length));
  else if (specifier.startsWith('@docmost/db/')) base = resolve(SRC_ROOT, 'database', specifier.slice('@docmost/db/'.length));
  else if (specifier.startsWith('@docmost/transactional/')) {
    base = resolve(SRC_ROOT, 'integrations/transactional', specifier.slice('@docmost/transactional/'.length));
  }
  if (base === null) return null;
  for (const candidate of [base, `${base}.ts`, join(base, 'index.ts')]) {
    if (/\.ts$/.test(candidate) && existsSync(candidate)) return rel(candidate);
  }
  return null;
}

interface ValueImport {
  specifier: string;
  /** The names a named import brings in; '*' for a namespace, default, side-effect, require or dynamic import. */
  names: string[] | '*';
}

/** Every import that loads a module at run time: type-only imports (and type-only specifiers) are left out. */
function valueImports(file: string, text: string): ValueImport[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: ValueImport[] = [];
  const named = (elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): string[] =>
    elements.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text);
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const specifier = node.moduleSpecifier.text;
      if (!clause) found.push({ specifier, names: '*' }); // a side-effect import
      else if (!clause.isTypeOnly) {
        const bindings = clause.namedBindings;
        if (clause.name || (bindings && ts.isNamespaceImport(bindings))) found.push({ specifier, names: '*' });
        else if (bindings && ts.isNamedImports(bindings)) {
          const names = named(bindings.elements);
          if (names.length > 0) found.push({ specifier, names });
        }
      }
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly) {
      const specifier = node.moduleSpecifier.text;
      const clause = node.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        const names = named(clause.elements);
        if (names.length > 0) found.push({ specifier, names });
      } else found.push({ specifier, names: '*' });
    }
    if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      const expr = node.moduleReference.expression;
      if (ts.isStringLiteral(expr)) found.push({ specifier: expr.text, names: '*' });
    }
    if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        found.push({ specifier: (node.arguments[0] as ts.StringLiteralLike).text, names: '*' });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

interface Edge {
  file: string;
  specifier: string;
  names: string[] | '*';
  /** The parser package it loads, if any. */
  pkg: string | null;
  /** The server source it loads, if any. */
  target: string | null;
}

const childOnly = new Set(CHILD_ONLY);
const show = (e: Edge) => `${e.file} -> ${e.pkg ?? e.target ?? e.specifier}${e.names === '*' ? '' : ` {${e.names.join(', ')}}`}`;

/** Part 1: a parser import that is neither child-only nor an allowed engine import (with only its allowed names). */
function parserViolations(edges: Edge[]): string[] {
  return edges
    .filter((e) => e.pkg !== null && !childOnly.has(e.file))
    .filter((e) => {
      const allowed = ENGINE_PARSER_IMPORTS[e.file];
      if (!allowed || allowed.pkg !== e.pkg || e.names === '*') return true;
      return e.names.some((n) => !allowed.names.includes(n));
    })
    .map(show);
}

/** Part 2: a child-only module imported by a module that is not. */
function childOnlyViolations(edges: Edge[]): string[] {
  return edges.filter((e) => e.target !== null && childOnly.has(e.target) && !childOnly.has(e.file)).map(show);
}

const edgesOf = (absFile: string, text: string): Edge[] =>
  valueImports(absFile, text).map((i) => ({
    file: rel(absFile),
    specifier: i.specifier,
    names: i.names,
    pkg: parserPackage(i.specifier),
    target: resolveLocal(absFile, i.specifier),
  }));

describe('wiki-v2 issue 1032: only the converter child loads an HTML parser (static)', () => {
  const files = walk(SRC_ROOT, []);
  const edges = files.flatMap((file) => edgesOf(file, readFileSync(file, 'utf8')));

  it('scanned the server sources; every listed module exists, and every engine exception still imports its parser', () => {
    expect(files.length).toBeGreaterThan(500);
    const scanned = new Set(files.map(rel));
    expect(CHILD_ONLY.filter((f) => !scanned.has(f))).toEqual([]);
    for (const [file, { pkg }] of Object.entries(ENGINE_PARSER_IMPORTS)) {
      expect(`${file}: ${edges.some((e) => e.file === file && e.pkg === pkg)}`).toBe(`${file}: true`);
    }
    // The rule sees the child's own parser imports (it is not blind to them).
    expect(edges.some((e) => e.file === 'editor-compat/import/bounded-html.ts' && e.pkg === 'cheerio')).toBe(true);
  });

  it('a parser package is imported only by a child-only module, or by an engine exception with only its named imports', () => {
    expect(parserViolations(edges)).toEqual([]);
  });

  it('a child-only module is imported only by child-only modules', () => {
    expect(childOnlyViolations(edges)).toEqual([]);
    // It does resolve local imports (between child-only modules here).
    expect(
      edges.some((e) => e.file === 'editor-compat/import/import-prepass.ts' && e.target === 'editor-compat/import/bounded-html.ts'),
    ).toBe(true);
  });

  it('anti-vacuity: an engine module that imports a parser, or a child-only module, is caught; type-only imports are not', () => {
    const at = (file: string, text: string) => edgesOf(join(SRC_ROOT, file), text);
    const engine = 'integrations/import/services/import.service.ts';
    for (const text of [
      `import { load } from 'cheerio';`,
      `import * as cheerio from 'cheerio';`,
      `import cheerio from 'cheerio';`,
      `export { parse } from 'parse5';`,
      `const p = require('htmlparser2');`,
      `const c = await import('css-select');`,
      `import { selectAll } from 'css-select/lib/index';`,
      `import { Window } from 'happy-dom';`,
      `import { JSDOM } from 'jsdom';`,
      `import 'parse5-htmlparser2-tree-adapter';`,
      `import { type CheerioAPI, load } from 'cheerio';`,
    ]) {
      expect(`${text}: ${parserViolations(at(engine, text)).length}`).toBe(`${text}: 1`);
    }
    // An engine exception may import only its named items.
    const exception = 'common/helpers/prosemirror/html/generateJSON.ts';
    expect(parserViolations(at(exception, `import { Window } from 'happy-dom';`))).toEqual([]);
    expect(parserViolations(at(exception, `import { Document } from 'happy-dom';`))).toHaveLength(1);
    expect(parserViolations(at(exception, `import * as hd from 'happy-dom';`))).toHaveLength(1);
    expect(parserViolations(at(exception, `import { load } from 'cheerio';`))).toHaveLength(1);
    // The pre-pass's own reference reader: no longer an engine exception (wiki-v2 issue 1032 moved it to the child).
    expect(parserViolations(at(engine, `import { Tokenizer } from 'parse5';`))).toHaveLength(1);
    // A child-only module reached from the engine, by any path form.
    for (const text of [
      `import { loadImportHtml } from '../../../editor-compat/import/bounded-html';`,
      `import { formatImportHtml } from 'src/integrations/import/utils/import-formatter';`,
      `export * from '../../../editor-compat/content-parse/content-parse.ops';`,
      `const w = require('../../../editor-compat/content-parse/content-parse.worker');`,
      `import x = require('../utils/table-utils');`,
    ]) {
      expect(`${text}: ${childOnlyViolations(at(engine, text)).length}`).toBe(`${text}: 1`);
    }
    // Erased at compile time: never a violation.
    expect(parserViolations(at(engine, `import type { CheerioAPI } from 'cheerio';`))).toEqual([]);
    expect(parserViolations(at(engine, `import { type CheerioAPI } from 'cheerio';`))).toEqual([]);
    expect(
      childOnlyViolations(at(engine, `import type { ParseRequest } from '../../../editor-compat/content-parse/content-parse.worker';`)),
    ).toEqual([]);
    expect(parserViolations(at(engine, `import { load } from 'js-yaml';`))).toEqual([]);
  });
});

// ─────────────── every happy-dom window is the network-isolated one ───────────────

/** The one file that may import happy-dom, and the one function that may construct from it. */
const HAPPY_DOM_FILE = 'common/helpers/prosemirror/html/generateJSON.ts';
const HAPPY_DOM_FACTORY = 'createNetworkIsolatedWindow';

/** Like `walk`, but INCLUDING `ee/` (empty in this build; a file there would still be server code). */
const walkAll = (dir: string, out: string[]): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', '__fixtures__'].includes(entry.name)) walkAll(full, out);
    } else if (/\.ts$/.test(entry.name) && !/\.(spec|testkit|d)\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
};

/**
 * Every `new X(…)` in `file` whose callee is a value imported from happy-dom (named, aliased, default, or a member of
 * a namespace import, `hd.Window`), with the function it sits in: `<file>:<enclosing function>`.
 */
function happyDomConstructions(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const bound = new Set<string>();
  const namespaces = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (stmt.moduleSpecifier.text !== 'happy-dom' && !stmt.moduleSpecifier.text.startsWith('happy-dom/')) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) bound.add(clause.name.text);
    const b = clause.namedBindings;
    if (b && ts.isNamespaceImport(b)) namespaces.add(b.name.text);
    if (b && ts.isNamedImports(b)) for (const e of b.elements) if (!e.isTypeOnly) bound.add(e.name.text);
  }
  const enclosing = (n: ts.Node): string => {
    for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
      if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) return p.name.getText(sf);
      if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && ts.isVariableDeclaration(p.parent)) {
        return p.parent.name.getText(sf);
      }
    }
    return '<module>';
  };
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isNewExpression(n)) {
      const c = n.expression;
      const fromHappyDom =
        (ts.isIdentifier(c) && bound.has(c.text)) ||
        (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && namespaces.has(c.expression.text));
      if (fromHappyDom) out.push(`${file}:${enclosing(n)}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Violations of the window rule for one file: a happy-dom import outside HAPPY_DOM_FILE, or a construction elsewhere. */
function happyDomViolations(file: string, text: string): string[] {
  const imports = edgesOf(join(SRC_ROOT, file), text)
    .filter((e) => e.pkg === 'happy-dom' && file !== HAPPY_DOM_FILE)
    .map((e) => `import: ${show(e)}`);
  const built = happyDomConstructions(file, text)
    .filter((site) => site !== `${HAPPY_DOM_FILE}:${HAPPY_DOM_FACTORY}`)
    .map((site) => `new: ${site}`);
  return [...imports, ...built];
}

describe('every happy-dom window goes through createNetworkIsolatedWindow (static, ee/ included)', () => {
  const files = walkAll(SRC_ROOT, []);
  const sources = files.map((abs) => ({ file: rel(abs), text: readFileSync(abs, 'utf8') }));

  it('happy-dom is imported by one file only (child-only modules included), and constructed once, in the factory', () => {
    expect(sources.flatMap((s) => happyDomViolations(s.file, s.text))).toEqual([]);
    const sites = sources.flatMap((s) => happyDomConstructions(s.file, s.text));
    expect(sites).toEqual([`${HAPPY_DOM_FILE}:${HAPPY_DOM_FACTORY}`]);
  });

  it('anti-vacuity: a raw window anywhere else, an alias, a namespace, a second one in the same file, an ee/ file', () => {
    const generate = HAPPY_DOM_FILE;
    expect(happyDomViolations(generate, `import { Window } from 'happy-dom';\nconst w = new Window();`)).toEqual([
      `new: ${generate}:<module>`,
    ]);
    expect(
      happyDomViolations(generate, `import { Window } from 'happy-dom';\nexport function other() { return new Window(); }`),
    ).toEqual([`new: ${generate}:other`]);
    expect(
      happyDomViolations(generate, `import { Window as W } from 'happy-dom';\nexport function ${HAPPY_DOM_FACTORY}() { return new W(); }`),
    ).toEqual([]);
    const child = CHILD_ONLY[0];
    expect(happyDomViolations(child, `import { Window } from 'happy-dom';\nconst w = new Window();`)).toHaveLength(2);
    expect(happyDomViolations('ee/x.ts', `import * as hd from 'happy-dom';\nconst w = new hd.Window();`)).toHaveLength(2);
    expect(happyDomViolations('ee/y.ts', `import { GlobalWindow } from 'happy-dom';\nconst w = new GlobalWindow();`)).toHaveLength(2);
    // A type-only import constructs nothing and loads nothing.
    expect(happyDomViolations('ee/z.ts', `import type { Window } from 'happy-dom';\nlet w: Window;`)).toEqual([]);
  });
});
