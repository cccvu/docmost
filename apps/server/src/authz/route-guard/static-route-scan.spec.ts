import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { scanRoutes, type StaticRoute } from './static-route-scan';

/**
 * Fixture test for the static route scanner — NOT upstream Docmost code.
 *
 * Runs fixture controllers in a temp directory through the real `scanRoutes`, so the class-level marker flag and
 * the session-mint tell that `session-scoped-allowlist.spec.ts` relies on are proven on known inputs.
 */
describe('scanRoutes on fixture controllers', () => {
  let root: string;
  let routes: StaticRoute[];
  const route = (controller: string, handler: string) =>
    routes.find((r) => r.controller === controller && r.handler === handler);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'route-scan-'));
    mkdirSync(join(root, 'fixture'));
    writeFileSync(
      join(root, 'fixture', 'class-marked.controller.ts'),
      [
        '@SessionScopedRoute()',
        '@UseGuards(NativeAuthModeGuard)',
        "@Controller('class-marked')",
        'export class ClassMarkedController {',
        "  @Post('a')",
        '  a() { return 1; }',
        '}',
      ].join('\n'),
    );
    writeFileSync(
      join(root, 'fixture', 'handler-marked.controller.ts'),
      [
        '@UseGuards(NativeAuthModeGuard)',
        "@Controller('handler-marked')",
        'export class HandlerMarkedController {',
        '  @SessionScopedRoute()',
        "  @Post('marked')",
        '  marked(res) { clearDocmostAuthCookie(res, this.env); }',
        "  @Post('sets-cookie')",
        '  setsCookie(res, token) { setDocmostAuthCookie(res, token, this.env); }',
        "  @Post('mints')",
        '  async mints(user) { return this.sessionService.createSessionAndToken(user); }',
        "  @Post('clears')",
        '  clears(res) { res.clearCookie(docmostAuthCookieName(this.env), docmostAuthCookieClearOptions(this.env)); }',
        '}',
      ].join('\n'),
    );
    routes = scanRoutes(root);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('sees every fixture route', () => {
    expect(routes.map((r) => `${r.controller}.${r.handler}`).sort()).toEqual([
      'ClassMarkedController.a',
      'HandlerMarkedController.clears',
      'HandlerMarkedController.marked',
      'HandlerMarkedController.mints',
      'HandlerMarkedController.setsCookie',
    ]);
  });

  it('flags a class-level @SessionScopedRoute() as class-level', () => {
    expect(route('ClassMarkedController', 'a')?.isClassLevelSessionScoped).toBe(true);
    expect(route('ClassMarkedController', 'a')?.isSessionScopedRoute).toBe(true);
  });

  it('does not flag a handler-level marker as class-level', () => {
    expect(route('HandlerMarkedController', 'marked')?.isSessionScopedRoute).toBe(true);
    expect(route('HandlerMarkedController', 'marked')?.isClassLevelSessionScoped).toBe(false);
  });

  it('counts a handler that sets the auth cookie or mints a session as minting', () => {
    expect(route('HandlerMarkedController', 'setsCookie')?.mintsNativeSession).toBe(true);
    expect(route('HandlerMarkedController', 'mints')?.mintsNativeSession).toBe(true);
  });

  it('does not count a handler that only clears the cookie as minting', () => {
    expect(route('HandlerMarkedController', 'clears')?.mintsNativeSession).toBe(false);
    expect(route('HandlerMarkedController', 'marked')?.mintsNativeSession).toBe(false);
  });
});
