/**
 * Fitness function: the fork's Fastify hook modules (`ResponseHeadersModule`, `TrustedIpModule`) are in `AppModule`.
 *
 * Their behavioural specs (`response-headers.spec.ts`, `trust-proxy.http.spec.ts`) prove a module works when it is
 * imported, so deleting the import from `app.module.ts` would leave them green while the hook is gone. This reads the
 * real `@Module({ imports })` array of `app.module.ts` with the TypeScript AST (comments and strings do not
 * count) and fails when the module is not in it.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import * as ts from 'typescript';

const APP_MODULE = resolve(__dirname, '..', '..', 'app.module.ts');

/**
 * Identifier names listed in the `imports` array of a `@Module({...})` class decorator. Only the decorator's own
 * argument counts: an `imports` array nested inside it (a `forRootAsync({ imports })` option) installs nothing at
 * the root.
 */
export function appModuleImports(text: string): string[] {
  const sf = ts.createSourceFile(
    'app.module.ts',
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node)) {
      for (const decorator of ts.getDecorators(node) ?? []) {
        const call = decorator.expression;
        if (
          !ts.isCallExpression(call) ||
          !ts.isIdentifier(call.expression) ||
          call.expression.text !== 'Module'
        )
          continue;
        const options = call.arguments[0];
        if (!options || !ts.isObjectLiteralExpression(options)) continue;
        for (const prop of options.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            ts.isIdentifier(prop.name) &&
            prop.name.text === 'imports' &&
            ts.isArrayLiteralExpression(prop.initializer)
          ) {
            for (const el of prop.initializer.elements) {
              if (ts.isIdentifier(el)) names.push(el.text);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

describe("AppModule installs the fork's Fastify hook modules", () => {
  it('lists ResponseHeadersModule in its imports', () => {
    expect(appModuleImports(readFileSync(APP_MODULE, 'utf8'))).toContain(
      'ResponseHeadersModule',
    );
  });

  it('lists TrustedIpModule in its imports (the trusted request.ip hook)', () => {
    expect(appModuleImports(readFileSync(APP_MODULE, 'utf8'))).toContain(
      'TrustedIpModule',
    );
  });

  it("does not count an imports array nested inside another module's options", () => {
    const text = `@Module({ imports: [Other.forRootAsync({ imports: [ResponseHeadersModule] })] }) class A {}`;
    expect(appModuleImports(text)).not.toContain('ResponseHeadersModule');
  });

  it('does not count an imports array outside a @Module decorator', () => {
    const text = `const options = { imports: [ResponseHeadersModule] }; @Injectable({ imports: [ResponseHeadersModule] }) class A {}`;
    expect(appModuleImports(text)).not.toContain('ResponseHeadersModule');
  });

  it('does not count an import that only appears in a comment or a string', () => {
    const text = `@Module({ imports: [Other /* ResponseHeadersModule */, 'ResponseHeadersModule'] }) class A {}`;
    expect(appModuleImports(text)).not.toContain('ResponseHeadersModule');
  });
});
