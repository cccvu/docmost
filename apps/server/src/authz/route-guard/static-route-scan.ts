import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

/**
 * CCC Layer-C static route scanner — NOT upstream Docmost code (GitHub #13).
 *
 * Enumerates every Nest controller route by PARSING the source of each `*.controller.ts` with the TypeScript
 * compiler API — deliberately NOT by importing/booting anything. Import-based reflection would drag each
 * controller's entire transitive service graph through jest (workspace packages that must be pre-built, `.tsx`
 * email templates the fork's jest config doesn't resolve, DB/Redis modules), making the fitness function
 * fragile to unrelated changes. A pure text/AST scan is immune to all of that: no build, no DB, no imports.
 * It reads decorators exactly as written, yielding a STATIC SUPERSET of the runtime route set — the
 * fail-closed posture a route-inventory guard wants (it can only over-report, never miss a written route).
 *
 * Guards are matched by NAME (the identifier in `@UseGuards(...)`), consistent with how the runtime
 * PlatformAuthorizationGuard matches (see AUTH_GUARD_NAMES in route-classification.ts).
 */

export interface StaticRoute {
  file: string; // relative to srcRoot
  controller: string; // class name
  handler: string; // method name
  /** @Public() (Docmost) or @PlatformPublic() on the class or the handler. */
  isPublic: boolean;
  /** @PlatformAuthz(...) on the class or the handler. */
  isForkAuthz: boolean;
  /** @SessionScopedRoute() on the handler or class — the native-auth allowlist marker (seams #87/#88). */
  isSessionScopedRoute: boolean;
  /**
   * @SessionScopedRoute() on the controller CLASS specifically (not OR-merged with the handler). Must always
   * be false: the guard reads the marker handler-only, so a class-level marker is ignored and would be a
   * silent fail-open hazard for the allowlist. The fitness test asserts this is false for every route.
   */
  isClassLevelSessionScoped: boolean;
  /** Guard identifier names from @UseGuards(...) on the class + handler (deduped). */
  guardNames: string[];
  /**
   * The handler BODY appears to mint a native session — it sets the `authToken` cookie
   * (`res.setCookie('authToken', …)` / the AuthController `setAuthCookie(…)` helper) or calls the
   * `createSessionAndToken(…)` session-token factory. A static (text) tell, deliberately over-reporting so a
   * fitness test can assert "every DETECTED native-session route is denied in remote (under
   * NativeAuthModeGuard and NOT @SessionScopedRoute())".
   *
   * SCOPE — do NOT overstate this as "any new minter fails RED": it catches mints written with the known
   * patterns above. A future handler that establishes a session via an UNRECOGNIZED indirection (a
   * differently-named cookie/helper, or delegating the cookie-set to a service) would NOT be flagged.
   * `AuthController` is backstopped by the fail-closed class-level guard regardless of this tell; OTHER
   * controllers rely on this heuristic, so widen the pattern below whenever session issuance changes. See
   * session-scoped-allowlist.spec.ts.
   */
  mintsNativeSession: boolean;
  /**
   * The handler's full source text (decorators included). Family fitness specs test their own text tells against it
   * through `handlerCalls`, so a new tell is a regex in the spec that owns it, not another boolean here (#636).
   */
  handlerText: string;
  /**
   * The request path as written, under main.ts's global `api` prefix: `'/api/' + @Controller arg + route arg`, with
   * slashes normalized (`@Post('/')` on `@Controller('groups')` is `/api/groups`). `null` when either decorator's
   * path is not one static string (an array, a variable). The prefix's exclude list (robots.txt, share pages, mcp)
   * is not modeled. `remote-refusal.fitness.spec.ts` checks every refused route's audit `route` against it.
   */
  httpPath: string | null;
}

/** Whether a route's handler text matches a family spec's text tell (e.g. `/\.deleteSpace\s*\(/`). */
export const handlerCalls = (r: StaticRoute, re: RegExp): boolean => re.test(r.handlerText);

// Text tell that a handler body establishes a native session. Matches the session-cookie set — the raw
// `setCookie('authToken'` / `setCookie("__Host-authToken"` literal (either name, #310), the AuthController
// `setAuthCookie(` helper, the CCC `setDocmostAuthCookie(` / `docmostAuthCookieSetOptions(` seam (#310), and
// the `createSessionAndToken(` session-token factory every current mint funnels through. It keys on the
// SET-options/wrapper, NOT the shared name helper `docmostAuthCookieName(` — that also appears in CLEAR
// sites (logout, hostname-change), and flagging the @SessionScopedRoute logout as a minter would red
// session-scoped-allowlist.spec.ts. A HEURISTIC (see the mintsNativeSession doc): it over-reports on purpose
// but cannot see a session minted via an unrecognized indirection — widen it if session issuance grows a new
// shape. Exported so session-scoped-allowlist.spec.ts can exercise the CLASSIFIER directly (not just the walk).
export const NATIVE_SESSION_MINT_RE =
  /setCookie\(\s*['"](?:__Host-)?authToken['"]|setAuthCookie\s*\(|setDocmostAuthCookie\s*\(|docmostAuthCookieSetOptions\s*\(|createSessionAndToken\s*\(/;

// The session-mint primitives a handler can call directly; each is also a NATIVE_SESSION_MINT_RE tell, which
// session-scoped-allowlist.spec.ts checks.
export const HANDLER_MINT_PRIMITIVES: ReadonlySet<string> = new Set(['createSessionAndToken', 'setDocmostAuthCookie']);

// The session-mint primitives whose callers session-scoped-allowlist.spec.ts pins. A new primitive goes here, and in
// HANDLER_MINT_PRIMITIVES too when a handler can call it; `generateAccessToken` is reached only through
// `createSessionAndToken`, which that spec pins.
export const SESSION_MINT_PRIMITIVES: ReadonlySet<string> = new Set([...HANDLER_MINT_PRIMITIVES, 'generateAccessToken']);

const CONTROLLER_DECORATORS = new Set(['Controller']);
const ROUTE_DECORATORS = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'Options', 'Head', 'All', 'Search']);
const PUBLIC_DECORATORS = new Set(['Public', 'PlatformPublic']);
const FORK_AUTHZ_DECORATORS = new Set(['PlatformAuthz']);
const SESSION_SCOPED_DECORATORS = new Set(['SessionScopedRoute']);
// Skipping `ee` is sound only while it stays empty, which `authz/mode/enterprise-code.ts` enforces at boot.
const SKIP_DIRS = new Set(['ee', 'node_modules', 'dist']);

function walkControllerFiles(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(name)) walkControllerFiles(full, out);
    } else if (name.endsWith('.controller.ts') && !name.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
}

/** The decorator's identifier name (`@Get(...)` -> "Get", `@UseGuards(...)` -> "UseGuards"), or undefined. */
function decoratorName(dec: ts.Decorator): string | undefined {
  const expr = dec.expression;
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) return expr.expression.text;
  if (ts.isIdentifier(expr)) return expr.text; // bare `@Public` (no parens) — defensive
  return undefined;
}

/**
 * The static path argument of a `@Controller(...)` / route decorator: `''` when absent, the text of a single string
 * literal, `null` for anything else (an array of paths, a variable, an options object).
 */
function decoratorPath(decs: readonly ts.Decorator[], names: ReadonlySet<string>): string | null {
  const dec = decs.find((d) => {
    const n = decoratorName(d);
    return n !== undefined && names.has(n);
  });
  if (!dec || !ts.isCallExpression(dec.expression)) return '';
  const [arg] = dec.expression.arguments;
  if (arg === undefined) return '';
  return ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg) ? arg.text : null;
}

/** `/api/<controller>/<route>` with duplicate and trailing slashes collapsed, or null if either part is dynamic. */
function joinHttpPath(controllerPath: string | null, routePath: string | null): string | null {
  if (controllerPath === null || routePath === null) return null;
  const joined = `/api/${controllerPath}/${routePath}`.replace(/\/{2,}/g, '/');
  return joined.length > 1 ? joined.replace(/\/$/, '') : joined;
}

/** The trailing identifier of an expression: `JwtAuthGuard` or `guards.JwtAuthGuard` -> "JwtAuthGuard". */
function trailingName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (ts.isNewExpression(expr)) return trailingName(expr.expression); // @UseGuards(new Foo())
  return undefined;
}

interface DecoratorFacts {
  isPublic: boolean;
  isForkAuthz: boolean;
  isSessionScopedRoute: boolean;
  guardNames: string[];
}

function readDecorators(node: ts.HasDecorators): DecoratorFacts {
  const facts: DecoratorFacts = {
    isPublic: false,
    isForkAuthz: false,
    isSessionScopedRoute: false,
    guardNames: [],
  };
  for (const dec of ts.getDecorators(node) ?? []) {
    const name = decoratorName(dec);
    if (name && PUBLIC_DECORATORS.has(name)) facts.isPublic = true;
    if (name && FORK_AUTHZ_DECORATORS.has(name)) facts.isForkAuthz = true;
    if (name && SESSION_SCOPED_DECORATORS.has(name)) facts.isSessionScopedRoute = true;
    if (name === 'UseGuards' && ts.isCallExpression(dec.expression)) {
      for (const arg of dec.expression.arguments) {
        const g = trailingName(arg);
        if (g) facts.guardNames.push(g);
      }
    }
  }
  return facts;
}

/** Scan every controller under srcRoot and return one StaticRoute per route handler. */
export function scanRoutes(srcRoot: string): StaticRoute[] {
  const files: string[] = [];
  walkControllerFiles(srcRoot, files);
  files.sort();

  const routes: StaticRoute[] = [];
  for (const full of files) {
    const file = full.slice(srcRoot.length + 1);
    const src = readFileSync(full, 'utf8');
    const sf = ts.createSourceFile(full, src, ts.ScriptTarget.Latest, /*setParentNodes*/ true);

    for (const stmt of sf.statements) {
      if (!ts.isClassDeclaration(stmt) || !stmt.name) continue;
      const classFacts = readDecorators(stmt);
      const isController = (ts.getDecorators(stmt) ?? []).some((d) => decoratorName(d) === 'Controller');
      if (!isController) continue;
      const controller = stmt.name.text;
      const controllerPath = decoratorPath(ts.getDecorators(stmt) ?? [], CONTROLLER_DECORATORS);

      for (const member of stmt.members) {
        if (!ts.isMethodDeclaration(member) || !member.name || !ts.isIdentifier(member.name)) continue;
        const mDecs = ts.getDecorators(member) ?? [];
        const isRoute = mDecs.some((d) => {
          const n = decoratorName(d);
          return n !== undefined && ROUTE_DECORATORS.has(n);
        });
        if (!isRoute) continue;

        const methodFacts = readDecorators(member);
        const handlerText = member.getText(sf);
        routes.push({
          file,
          controller,
          handler: member.name.text,
          isPublic: classFacts.isPublic || methodFacts.isPublic,
          isForkAuthz: classFacts.isForkAuthz || methodFacts.isForkAuthz,
          isSessionScopedRoute:
            classFacts.isSessionScopedRoute || methodFacts.isSessionScopedRoute,
          isClassLevelSessionScoped: classFacts.isSessionScopedRoute,
          mintsNativeSession: NATIVE_SESSION_MINT_RE.test(handlerText),
          handlerText,
          httpPath: joinHttpPath(controllerPath, decoratorPath(mDecs, ROUTE_DECORATORS)),
          guardNames: [...new Set([...classFacts.guardNames, ...methodFacts.guardNames])],
        });
      }
    }
  }
  return routes;
}
