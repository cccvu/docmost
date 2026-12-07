import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { handlerCalls, scanRoutes } from '../route-guard/static-route-scan';
import { GOVERNED_IMPORT_ROUTES, ImportAdmissionInterceptor } from './import-admission.interceptor';
import { ImportAdmissionModule } from './import-admission.module';

/**
 * Import admission FITNESS TEST (wiki-v2 #1035) — NOT upstream Docmost code.
 *
 * The interceptor acts by `Controller.handler` key, so it is only as good as its key set. Pinned statically (no boot):
 *  - the governed keys are EXACTLY the routes whose handler reaches the zip import (`.importZip(`), both directions,
 *    so a renamed handler or a new zip-import route goes red instead of unadmitted;
 *  - AuthzModule imports ImportAdmissionModule, which registers the interceptor as its one APP_INTERCEPTOR.
 */
const SRC_ROOT = join(__dirname, '..', '..');
const IMPORT_ZIP_CALL_RE = /\.importZip\s*\(/;

describe('import admission governs every route that starts a zip import (wiki-v2 #1035)', () => {
  const routes = scanRoutes(SRC_ROOT);
  const key = (r: { controller: string; handler: string }) => `${r.controller}.${r.handler}`;

  it('scans a meaningful tree', () => {
    expect(routes.length).toBeGreaterThanOrEqual(80);
  });

  it('the governed keys are EXACTLY the routes whose handler reaches the zip import', () => {
    const reaching = routes.filter((r) => handlerCalls(r, IMPORT_ZIP_CALL_RE)).map(key).sort();
    expect(reaching).toEqual([...GOVERNED_IMPORT_ROUTES].sort());
  });

  it('AuthzModule imports ImportAdmissionModule (read from its @Module decorator)', () => {
    const file = join(SRC_ROOT, 'authz', 'authz.module.ts');
    expect(moduleImports(file, readFileSync(file, 'utf8'))).toContain('ImportAdmissionModule');
  });

  it('ImportAdmissionModule registers the admission interceptor as its one APP_INTERCEPTOR', () => {
    const providers = (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, ImportAdmissionModule) ?? []) as Array<{
      provide?: unknown;
      useClass?: unknown;
    }>;
    expect(providers.filter((p) => p?.provide === APP_INTERCEPTOR).map((p) => p.useClass)).toEqual([
      ImportAdmissionInterceptor,
    ]);
  });
});

function moduleImports(fileName: string, source: string): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isDecorator(node) &&
      ts.isCallExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Module'
    ) {
      const arg = node.expression.arguments[0];
      if (arg && ts.isObjectLiteralExpression(arg)) {
        for (const p of arg.properties) {
          if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'imports' && ts.isArrayLiteralExpression(p.initializer)) {
            for (const el of p.initializer.elements) if (ts.isIdentifier(el)) names.push(el.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}
