import { readFileSync } from 'fs';
import { join, relative, sep } from 'path';
import * as ts from 'typescript';
import { ownerOf, sourceFiles } from './ast-sink-scan';
import {
  scanRoutes,
  HANDLER_MINT_PRIMITIVES,
  NATIVE_SESSION_MINT_RE,
  SESSION_MINT_PRIMITIVES,
  StaticRoute,
} from './static-route-scan';

/**
 * Native-auth fail-closed ALLOWLIST fitness test — NOT upstream Docmost code (seams #87/#88).
 *
 * Pins the server-side native-auth disable (`AUTHZ_MODE=remote`) against silent regression. The guard is a
 * default-deny allowlist: in remote it 404s every route it runs on EXCEPT handlers marked
 * `@SessionScopedRoute()`. The guard unit test (native-auth-mode.guard.spec.ts) proves the guard's behavior on
 * a marked vs unmarked route; this proves the RIGHT routes are (un)marked and guarded on the REAL controllers
 * — which that test can't, because importing the real AuthController drags the fork's `.tsx` email templates
 * through jest (the known moduleNameMapper gap). So we assert it the Layer-C way: a static AST/source scan
 * (static-route-scan.ts), no imports, no boot. (native-auth-http.spec.ts complements this by BOOTING the real
 * controller on Fastify and proving the credential routes actually return 404 in remote.)
 *
 * Load-bearing invariants:
 *  - the session-scoped ALLOWLIST is EXACTLY {collab-token, logout} — a stray add re-opens a native route; a
 *    drop breaks the editor / logout. This is also the ONLY check that catches a class-level-marker fail-open,
 *    so it is kept exact and both-directional;
 *  - NO marker is at the controller-class level (the guard ignores a class marker, but we reject it loudly so
 *    nobody relies on the ignored-but-present state);
 *  - every native `authToken`-minting route THE SCANNER DETECTS (except the fork-owned service-bridge) is
 *    UNDER the guard AND not session-scoped → therefore denied in remote. That closes the invites/accept
 *    class for mints written with the recognized patterns: such a route added without the guard — or wrongly
 *    allowlisted — fails RED here, not in production;
 *  - the direct callers of the session-mint primitives (`SESSION_MINT_PRIMITIVES`) are EXACTLY the pinned list,
 *    so a new minting call site anywhere in src/ fails RED until it is classified;
 *  - one hop further, the route handlers that call one of those minting methods through `this.<method>(…)` or
 *    `this.<dep>.<method>(…)` (matched by method name) are EXACTLY the pinned list, and each is denied in remote, so
 *    a new route that returns a minted token in its body without setting the cookie fails RED too. Deeper hops and
 *    other receivers are not traced.
 *
 * SCOPE (honest limits, not a blanket guarantee): the minter invariant is only as complete as the
 * `mintsNativeSession` text heuristic (see static-route-scan.ts). A future handler that establishes a
 * session via an UNRECOGNIZED indirection (a differently-named cookie/helper, or delegating the cookie-set to
 * a service) would be invisible to this scan. `AuthController` is backstopped by the fail-closed class-level
 * guard regardless; other controllers rely on the heuristic — widen `NATIVE_SESSION_MINT_RE` when session
 * issuance changes. Tracked as a known limitation (wiki-v2 issue #139 follow-up).
 * A new session-mint primitive also goes in `SESSION_MINT_PRIMITIVES`, which the caller pin below traces.
 */
const SRC_ROOT = join(__dirname, '..', '..'); // .../apps/server/src
const SERVICE_BRIDGE_PREFIX = 'service-bridge/'; // fork-owned remote-mode session broker — intentionally native-session-minting

// The EXACT session-scoped allowlist: the only credential-controller routes reachable in remote (they carry
// no native credential). Update DELIBERATELY — this set must equal the ALB `docmost_auth_allow_paths`
// (collab-token + logout). Adding a row exposes a route in remote; removing one denies a needed route.
const EXPECTED_SESSION_SCOPED = ['AuthController.collabToken', 'AuthController.logout'].sort();

// Direct callers only, one entry per (file, enclosing owner, callee); the definitions are not calls.
function mintCallers(files: Array<{ file: string; src: string }>): string[] {
  const out = new Set<string>();
  for (const { file, src } of files) {
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : undefined;
        if (name && SESSION_MINT_PRIMITIVES.has(name)) out.add(`${file} :: ${ownerOf(node)} -> ${name}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...out].sort();
}

/** The method names that call a primitive directly: each hop-1 entry's owner, `Class.method` -> `method`. */
function mintingMethods(callers: readonly string[]): Set<string> {
  return new Set(callers.map((c) => c.split(' :: ')[1].split(' -> ')[0].split('.').pop()!));
}

type HandlerSource = Pick<StaticRoute, 'file' | 'controller' | 'handler' | 'handlerText'>;

// Hop 2: one entry per (route handler, receiver expression) for a call of a minting method on `this` or `this.<dep>`.
function handlerHopCallers(routes: readonly HandlerSource[], methods: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  const isThis = (e: ts.Expression) => e.kind === ts.SyntaxKind.ThisKeyword;
  for (const r of routes) {
    const sf = ts.createSourceFile('handler.ts', `class H {\n${r.handlerText}\n}`, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        methods.has(node.expression.name.text)
      ) {
        const recv = node.expression.expression;
        if (isThis(recv) || (ts.isPropertyAccessExpression(recv) && isThis(recv.expression))) {
          out.add(`${r.file} :: ${r.controller}.${r.handler} -> ${node.expression.getText(sf)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return [...out].sort();
}

const EXPECTED_MINT_CALLERS = [
  'core/auth/auth.controller.ts :: AuthController.setAuthCookie -> setDocmostAuthCookie',
  'core/auth/services/auth.service.ts :: AuthService.login -> createSessionAndToken',
  'core/auth/services/auth.service.ts :: AuthService.register -> createSessionAndToken',
  'core/auth/services/auth.service.ts :: AuthService.setup -> createSessionAndToken',
  'core/auth/services/auth.service.ts :: AuthService.passwordReset -> createSessionAndToken',
  'core/session/session.service.ts :: SessionService.createSessionAndToken -> generateAccessToken',
  'core/workspace/controllers/workspace.controller.ts :: WorkspaceController.acceptInvite -> setDocmostAuthCookie',
  'core/workspace/services/workspace-invitation.service.ts :: WorkspaceInvitationService.acceptInvitation -> createSessionAndToken',
  'service-bridge/service-bridge.controller.ts :: ServiceBridgeController.mintSession -> setDocmostAuthCookie',
  'service-bridge/service-bridge.service.ts :: ServiceBridgeService.mintSession -> createSessionAndToken',
].sort();

const EXPECTED_HANDLER_HOP = [
  'core/auth/auth.controller.ts :: AuthController.login -> this.authService.login',
  'core/auth/auth.controller.ts :: AuthController.login -> this.setAuthCookie',
  'core/auth/auth.controller.ts :: AuthController.passwordReset -> this.authService.passwordReset',
  'core/auth/auth.controller.ts :: AuthController.passwordReset -> this.setAuthCookie',
  'core/auth/auth.controller.ts :: AuthController.setupWorkspace -> this.authService.setup',
  'core/auth/auth.controller.ts :: AuthController.setupWorkspace -> this.setAuthCookie',
  'core/workspace/controllers/workspace.controller.ts :: WorkspaceController.acceptInvite -> this.workspaceInvitationService.acceptInvitation',
  'service-bridge/service-bridge.controller.ts :: ServiceBridgeController.mintSession -> this.service.mintSession',
].sort();

describe('native-auth fail-closed allowlist — @SessionScopedRoute() coverage (seams #87/#88)', () => {
  const routes = scanRoutes(SRC_ROOT);
  const key = (r: { controller: string; handler: string }) => `${r.controller}.${r.handler}`;

  it('scans a meaningful route set (guards against a silently-empty/broken scan)', () => {
    expect(routes.length).toBeGreaterThanOrEqual(80);
    // The scan must actually see markers/minters, or the assertions below are vacuously green.
    expect(routes.some((r) => r.isSessionScopedRoute)).toBe(true);
    expect(routes.some((r) => r.mintsNativeSession)).toBe(true);
  });

  it('marks EXACTLY the session-scoped allowlist {collab-token, logout} (a stray add or drop fails RED)', () => {
    const marked = routes.filter((r) => r.isSessionScopedRoute).map(key).sort();
    expect(marked).toEqual(EXPECTED_SESSION_SCOPED);
  });

  it('NEVER marks at the controller-class level (a class-level allow is a fail-OPEN hazard)', () => {
    const classLevel = routes.filter((r) => r.isClassLevelSessionScoped).map(key);
    expect(classLevel).toEqual([]);
  });

  it('every allowlisted route is actually under NativeAuthModeGuard (an unguarded "allow" is meaningless)', () => {
    const allowlistedButUnguarded = routes
      .filter((r) => r.isSessionScopedRoute && !r.guardNames.includes('NativeAuthModeGuard'))
      .map((r) => `${key(r)}  (${r.file})`);
    expect(allowlistedButUnguarded).toEqual([]);
  });

  it('EVERY native-session-minting route (except service-bridge) is DENIED in remote — guarded AND not session-scoped', () => {
    const notDenied = routes
      .filter((r) => r.mintsNativeSession && !r.file.startsWith(SERVICE_BRIDGE_PREFIX))
      .filter((r) => !r.guardNames.includes('NativeAuthModeGuard') || r.isSessionScopedRoute)
      .map((r) => `${key(r)}  (${r.file})`);
    // A minter that is NOT under NativeAuthModeGuard, or that IS session-scoped, would establish a native
    // session in remote — the invites/accept class of gap. Put it under @UseGuards(NativeAuthModeGuard) with
    // NO @SessionScopedRoute() (or, if it is genuinely the remote-mode broker, move it under service-bridge/).
    expect(notDenied).toEqual([]);
  });

  it('pins WorkspaceController.acceptInvite as guarded + not session-scoped (seam #88)', () => {
    const accept = routes.find(
      (r) => r.controller === 'WorkspaceController' && r.handler === 'acceptInvite',
    );
    expect(accept?.guardNames).toContain('NativeAuthModeGuard');
    expect(accept?.isSessionScopedRoute).toBe(false);
  });

  it('pins every direct caller of the session-mint primitives (a new caller must be classified first)', () => {
    const real = sourceFiles(SRC_ROOT).map((full) => ({
      file: relative(SRC_ROOT, full).split(sep).join('/'),
      src: readFileSync(full, 'utf8'),
    }));
    // Negative self-test: the same collector reports an extra caller and ignores a same-named definition.
    const extra = {
      file: 'core/probe/probe.service.ts',
      src: [
        'class Probe {',
        '  async createSessionAndToken() {}',
        '  async run() { return this.sessionService.createSessionAndToken(user); }',
        '}',
      ].join('\n'),
    };
    const callers = mintCallers(real);
    expect(mintCallers([...real, extra])).toEqual(
      [...callers, 'core/probe/probe.service.ts :: Probe.run -> createSessionAndToken'].sort(),
    );
    // A new minting caller must be classified BEFORE it joins this list: its route stays under
    // NativeAuthModeGuard with no @SessionScopedRoute(), it is a deliberate session-scoped allowlist entry, or it
    // lives in the fork-owned `service-bridge/` broker (the remote-mode session mint).
    expect(callers).toEqual(EXPECTED_MINT_CALLERS);
    // The primitives a handler can call directly are also handler-level mint tells for the route scan.
    for (const name of HANDLER_MINT_PRIMITIVES) {
      expect(SESSION_MINT_PRIMITIVES.has(name)).toBe(true);
      expect(NATIVE_SESSION_MINT_RE.test(`${name}(`)).toBe(true);
    }
  });

  it('pins every route handler that calls a minting method on this or this.<dep>, each denied in remote', () => {
    const real = sourceFiles(SRC_ROOT).map((full) => ({
      file: relative(SRC_ROOT, full).split(sep).join('/'),
      src: readFileSync(full, 'utf8'),
    }));
    const methods = mintingMethods(mintCallers(real));
    // Negative self-test: a probe route that returns `this.authService.login(…)` in its body is reported, through
    // either receiver shape; a free function or another object's method of the same name is not.
    const probe: HandlerSource = {
      file: 'core/probe/probe.controller.ts',
      controller: 'ProbeController',
      handler: 'probe',
      handlerText: [
        "@Post('probe')",
        'async probe() {',
        '  login(x);',
        '  other.authService.login(x);',
        '  await this.login(x);',
        '  return { token: await this.authService.login(x) };',
        '}',
      ].join('\n'),
    };
    expect(handlerHopCallers([probe], methods)).toEqual([
      'core/probe/probe.controller.ts :: ProbeController.probe -> this.authService.login',
      'core/probe/probe.controller.ts :: ProbeController.probe -> this.login',
    ]);
    const hop = handlerHopCallers(routes, methods);
    // A new entry is classified first, as for the direct callers above.
    expect(hop).toEqual(EXPECTED_HANDLER_HOP);
    const hopRoutes = routes.filter((r) => hop.some((h) => h.includes(` :: ${key(r)} -> `)));
    expect(hopRoutes).toHaveLength(5);
    const notDenied = hopRoutes
      .filter((r) => !r.file.startsWith(SERVICE_BRIDGE_PREFIX))
      .filter((r) => !r.guardNames.includes('NativeAuthModeGuard') || r.isSessionScopedRoute)
      .map(key);
    expect(notDenied).toEqual([]);
  });
});

// The minter heuristic is only as good as NATIVE_SESSION_MINT_RE. This exercises the CLASSIFIER directly
// (not just the walk) so the #310 __Host- rename cannot silently narrow detection: every mint SHAPE the
// fix introduces must still match, and — critically — the CLEAR shapes must NOT, or the @SessionScopedRoute
// logout would be flagged as a minter and red the allowlist assertion above.
describe('NATIVE_SESSION_MINT_RE recognizes every mint shape and no clear shape (meta-guard, #310)', () => {
  it('matches native-session MINT shapes', () => {
    // legacy + prod cookie-name literals
    expect(NATIVE_SESSION_MINT_RE.test(`res.setCookie('authToken', token, opts)`)).toBe(true);
    expect(NATIVE_SESSION_MINT_RE.test(`res.setCookie("__Host-authToken", token, opts)`)).toBe(true);
    // the AuthController helper + the CCC session-cookie seam (wrapper and inline options)
    expect(NATIVE_SESSION_MINT_RE.test(`this.setAuthCookie(res, token)`)).toBe(true);
    expect(NATIVE_SESSION_MINT_RE.test(`setDocmostAuthCookie(res, token, env)`)).toBe(true);
    expect(
      NATIVE_SESSION_MINT_RE.test(
        `res.setCookie(docmostAuthCookieName(env), token, docmostAuthCookieSetOptions(env))`,
      ),
    ).toBe(true);
    // the session-token factory
    expect(NATIVE_SESSION_MINT_RE.test(`await createSessionAndToken(user, workspace)`)).toBe(true);
  });

  it('does NOT match session CLEAR shapes (so @SessionScopedRoute logout is not a false minter)', () => {
    expect(NATIVE_SESSION_MINT_RE.test(`clearDocmostAuthCookie(res, env)`)).toBe(false);
    expect(
      NATIVE_SESSION_MINT_RE.test(
        `res.clearCookie(docmostAuthCookieName(env), docmostAuthCookieClearOptions(env))`,
      ),
    ).toBe(false);
    expect(NATIVE_SESSION_MINT_RE.test(`res.clearCookie('authToken')`)).toBe(false);
  });
});
