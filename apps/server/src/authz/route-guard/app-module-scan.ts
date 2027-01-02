import * as ts from 'typescript';

/**
 * CCC fitness-test helper — NOT upstream Docmost code. Reads the global enhancer registrations of a module file from
 * its TS AST, so a commented-out, stringified or stray provider never counts. Shared by the remote refusal (#636),
 * remote step-up (#713) and global-enhancer logger fitness specs; its meta-guard lives in remote-refusal.fitness.spec.ts.
 */

/** Nest's global enhancer tokens. */
export type AppEnhancerToken = 'APP_GUARD' | 'APP_INTERCEPTOR' | 'APP_FILTER' | 'APP_PIPE';
const ENHANCER_TOKENS = new Set<string>(['APP_GUARD', 'APP_INTERCEPTOR', 'APP_FILTER', 'APP_PIPE']);

/** Every `{ provide: APP_*, useClass: X }` in a `@Module({ providers: [...] })`, in order. */
export function appEnhancers(fileName: string, source: string): { token: AppEnhancerToken; useClass: string }[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const out: { token: AppEnhancerToken; useClass: string }[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isClassDeclaration(stmt)) continue;
    for (const dec of ts.getDecorators(stmt) ?? []) {
      const call = dec.expression;
      if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== 'Module') continue;
      const [meta] = call.arguments;
      if (!meta || !ts.isObjectLiteralExpression(meta)) continue;
      for (const prop of meta.properties) {
        if (!ts.isPropertyAssignment(prop) || prop.name.getText(sf) !== 'providers') continue;
        if (!ts.isArrayLiteralExpression(prop.initializer)) continue;
        for (const el of prop.initializer.elements) {
          if (!ts.isObjectLiteralExpression(el)) continue;
          const field = (name: string) =>
            el.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === name)
              ?.initializer;
          const provide = field('provide');
          const useClass = field('useClass');
          const token = provide && (ts.isIdentifier(provide) || ts.isStringLiteral(provide)) ? provide.text : undefined;
          if (token && ENHANCER_TOKENS.has(token) && useClass && ts.isIdentifier(useClass)) {
            out.push({ token: token as AppEnhancerToken, useClass: useClass.text });
          }
        }
      }
    }
  }
  return out;
}

/** The `useClass` names of every `{ provide: APP_INTERCEPTOR, useClass: X }` in a `@Module({ providers: [...] })`, in order. */
export function appInterceptors(fileName: string, source: string): string[] {
  return appEnhancers(fileName, source)
    .filter((e) => e.token === 'APP_INTERCEPTOR')
    .map((e) => e.useClass);
}
