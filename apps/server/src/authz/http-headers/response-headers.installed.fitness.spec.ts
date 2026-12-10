/**
 * Fitness function: `ResponseHeadersModule` is installed in `AppModule`.
 *
 * `response-headers.spec.ts` proves the module works when it is imported, so deleting the import from
 * `app.module.ts` would leave that suite green while every response lost its security headers. This reads the
 * real `@Module({ imports })` array of `app.module.ts` with the TypeScript AST (comments and strings do not
 * count) and fails when the module is not in it.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import * as ts from 'typescript';

const APP_MODULE = resolve(__dirname, '..', '..', 'app.module.ts');

/** Identifier names listed in the `imports` array of the file's `@Module({...})` decorator. */
export function appModuleImports(text: string): string[] {
  const sf = ts.createSourceFile('app.module.ts', text, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'imports' &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const el of node.initializer.elements) {
        if (ts.isIdentifier(el)) names.push(el.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

describe('AppModule installs the response-header seam', () => {
  it('lists ResponseHeadersModule in its imports', () => {
    expect(appModuleImports(readFileSync(APP_MODULE, 'utf8'))).toContain(
      'ResponseHeadersModule',
    );
  });

  it('does not count an import that only appears in a comment or a string', () => {
    const text = `@Module({ imports: [Other /* ResponseHeadersModule */, 'ResponseHeadersModule'] }) class A {}`;
    expect(appModuleImports(text)).not.toContain('ResponseHeadersModule');
  });
});
