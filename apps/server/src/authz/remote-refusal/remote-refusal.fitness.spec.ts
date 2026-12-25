import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { sourceFiles } from '../route-guard/ast-sink-scan';
import { scanRoutes } from '../route-guard/static-route-scan';
import { appInterceptors } from '../route-guard/app-module-scan';
import { REMOTE_REFUSAL_ENTRIES, REMOTE_REFUSED_ROUTES } from './remote-refusal.table';

/**
 * Remote refusal table FITNESS TEST (#636) — NOT upstream Docmost code.
 *
 * `RemoteNativeRefusalInterceptor` matches by `Controller.handler` key and writes `entry.route` into the audit row, so
 * the table is only as good as those strings. This pins them statically against the source (no boot):
 *  - every entry's key names a real route, and the route is a `@Post` whose scanned path equals `entry.route` (so
 *    neither a rename nor a path change upstream can leave a key that silently stops matching, or a row naming the
 *    wrong path);
 *  - a key shared by families is conditional in every one and names the same route (`buildRefusalIndex` throws too,
 *    but at import, where it reads as a crash);
 *  - app.module.ts registers the interceptor EXACTLY once as an APP_INTERCEPTOR, after the per-principal rate limiter,
 *    read from the TS AST of the `@Module` providers array (a commented-out or stray copy never counts), and nothing
 *    else in the tree references the class (so it is not also registered in a module the collab app loads).
 * Each family's key set is pinned both ways against its sink in the family specs beside this one.
 */
const SRC_ROOT = join(__dirname, '..', '..'); // .../apps/server/src
const INTERCEPTOR = 'RemoteNativeRefusalInterceptor';

/** Files (relative to SRC_ROOT) whose code — not comments or strings — names `identifier`. */
function filesReferencing(identifier: string): string[] {
  const hits: string[] = [];
  for (const full of sourceFiles(SRC_ROOT)) {
    const src = readFileSync(full, 'utf8');
    if (!src.includes(identifier)) continue;
    const sf = ts.createSourceFile(full, src, ts.ScriptTarget.Latest, true);
    let found = false;
    const visit = (n: ts.Node): void => {
      if (found) return;
      if (ts.isIdentifier(n) && n.text === identifier) found = true;
      else ts.forEachChild(n, visit);
    };
    visit(sf);
    if (found) hits.push(full.slice(SRC_ROOT.length + 1).split('\\').join('/'));
  }
  return hits.sort();
}

describe('the remote refusal table names real routes, once each (#636)', () => {
  const routes = scanRoutes(SRC_ROOT);
  const byKey = new Map(routes.map((r) => [`${r.controller}.${r.handler}`, r]));

  it('scans a meaningful tree (guards against a silently-empty scan)', () => {
    expect(routes.length).toBeGreaterThanOrEqual(80);
    expect(REMOTE_REFUSED_ROUTES.size).toBeGreaterThanOrEqual(20);
  });

  it.each(REMOTE_REFUSAL_ENTRIES.map((e) => [`${e.family.id} ${e.key}`, e.entry.route, e.key]))(
    '%s is a real @Post route at %s',
    (_label, route, key) => {
      const r = byKey.get(key);
      expect(r).toBeDefined();
      expect(r!.handlerText).toMatch(/@Post\s*\(/);
      expect(`POST ${r!.httpPath}`).toBe(route);
    },
  );

  it('a key shared by families is conditional in every family and names the same route', () => {
    const shared = [...REMOTE_REFUSED_ROUTES].filter(([, hits]) => hits.length > 1);
    expect(shared.map(([key]) => key)).toEqual(['UserController.updateUser']);
    for (const [key, hits] of shared) {
      expect([key, hits.every((h) => typeof h.entry.when === 'function')]).toEqual([key, true]);
      expect([key, new Set(hits.map((h) => h.entry.route)).size]).toEqual([key, 1]);
    }
  });

  it('no refused route is @Public (the interceptor attributes every row to an authenticated actor)', () => {
    expect([...REMOTE_REFUSED_ROUTES.keys()].filter((k) => byKey.get(k)?.isPublic)).toEqual([]);
  });

  it('app.module.ts registers the interceptor exactly once, after the per-principal rate limiter', () => {
    const order = appInterceptors('app.module.ts', readFileSync(join(SRC_ROOT, 'app.module.ts'), 'utf8'));
    expect(order.filter((c) => c === INTERCEPTOR)).toHaveLength(1);
    expect(order).toContain('PrincipalRateLimitInterceptor');
    expect(order.indexOf(INTERCEPTOR)).toBeGreaterThan(order.indexOf('PrincipalRateLimitInterceptor'));
    // The #467 access audit wraps it too, so each refused attempt lands in the access row.
    expect(order.indexOf(INTERCEPTOR)).toBeGreaterThan(order.indexOf('ApiAccessAuditInterceptor'));
    // The two interceptors it replaced are gone.
    expect(order).not.toContain('SpaceHardDeleteInterceptor');
    expect(order).not.toContain('SpaceNativeCreateInterceptor');
  });

  it('only app.module.ts and the interceptor’s own file name the class (no second registration elsewhere)', () => {
    expect(filesReferencing(INTERCEPTOR)).toEqual(['app.module.ts', 'authz/remote-refusal/remote-refusal.interceptor.ts']);
  });
});

// The registration check is only as strong as the shapes the parser reads. Pin them.
describe('appInterceptors reads only live @Module provider registrations (meta-guard)', () => {
  const mod = (providers: string, extra = '') =>
    `${extra}\n@Module({ imports: [], providers: [${providers}] })\nexport class AppModule {}`;

  it('reads the registrations in order', () => {
    expect(
      appInterceptors(
        'p.ts',
        mod(`A, { provide: APP_GUARD, useClass: G }, { provide: APP_INTERCEPTOR, useClass: X }, { provide: APP_INTERCEPTOR, useClass: Y }`),
      ),
    ).toEqual(['X', 'Y']);
  });

  it('counts a second registration twice', () => {
    expect(appInterceptors('p.ts', mod(`{ provide: APP_INTERCEPTOR, useClass: X }, { provide: APP_INTERCEPTOR, useClass: X }`))).toEqual([
      'X',
      'X',
    ]);
  });

  it.each([
    ['a commented-out provider', mod(`// { provide: APP_INTERCEPTOR, useClass: X },\n/* { provide: APP_INTERCEPTOR, useClass: X } */`)],
    ['a registration in a string', mod(`"{ provide: APP_INTERCEPTOR, useClass: X }"`)],
    ['a provider object outside @Module', mod('', `const p = { provide: APP_INTERCEPTOR, useClass: X };`)],
    ['a provider under another key', `@Module({ exports: [{ provide: APP_INTERCEPTOR, useClass: X }] }) class M {}`],
    ['a guard, not an interceptor', mod(`{ provide: APP_GUARD, useClass: X }`)],
  ])('ignores %s', (_l, src) => {
    expect(appInterceptors('p.ts', src)).toEqual([]);
  });
});
