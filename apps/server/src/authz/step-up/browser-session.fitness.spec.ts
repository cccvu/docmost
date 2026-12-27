import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { sourceFiles } from '../route-guard/ast-sink-scan';
import { scanRoutes } from '../route-guard/static-route-scan';

/**
 * Browser-only routes FITNESS TEST (wiki-v2 #1180) — NOT upstream Docmost code.
 *
 * The routes that change whether a person's own AI agent may use a restricted page must refuse every session the
 * integrator holds for an API or agent caller (`BrowserSessionGuard`). Pinned statically, both ways:
 *  - every route in BROWSER_ONLY is a real, authenticated `@Post` route that carries the guard after `JwtAuthGuard`;
 *  - every route under `/api/pages/agent-` is either BROWSER_ONLY or a reasoned read in NOT_BROWSER_ONLY, so a new
 *    route there must be classified by whoever adds it;
 *  - the routes carrying the guard are EXACTLY BROWSER_ONLY, and no other file names the class (no global
 *    registration, no wrapper).
 * The runtime half (relay and kindless sessions refused, browser passes) is `browser-session.guard.spec.ts`.
 */
const SRC_ROOT = join(__dirname, '..', '..'); // .../apps/server/src
const GUARD = 'BrowserSessionGuard';
const AGENT_ROUTE_RE = /^POST \/api\/pages\/agent-/;

const BROWSER_ONLY: readonly string[] = [
  'POST /api/pages/agent-access/enable',
  'POST /api/pages/agent-access/disable',
  'POST /api/pages/agent-veto/set',
  'POST /api/pages/agent-veto/clear',
];

const NOT_BROWSER_ONLY: ReadonlyMap<string, string> = new Map([
  [
    'POST /api/pages/agent-access/info',
    'a read of the caller’s own opt-in and veto state; it changes nothing an agent could use',
  ],
  [
    'POST /api/pages/agent-access/list',
    'an admin read of who opted in; it changes nothing an agent could use',
  ],
]);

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

describe('the browser-only routes carry BrowserSessionGuard, and only they do (#1180)', () => {
  const routes = scanRoutes(SRC_ROOT);
  const pathOf = (r: { httpPath: string | null; handlerText: string }) =>
    r.httpPath && /@Post\s*\(/.test(r.handlerText) ? `POST ${r.httpPath}` : `? ${r.httpPath}`;

  it('scans a meaningful tree (guards against a silently-empty scan)', () => {
    expect(routes.length).toBeGreaterThanOrEqual(80);
  });

  it.each(BROWSER_ONLY)('%s is one real authenticated @Post route carrying the guard after JwtAuthGuard', (path) => {
    const matches = routes.filter((r) => pathOf(r) === path);
    expect(matches).toHaveLength(1);
    const [r] = matches;
    expect(r.isPublic).toBe(false);
    expect(r.guardNames).toContain(GUARD);
    expect(r.guardNames).toContain('JwtAuthGuard');
    // Class guards run before method guards; the scan lists them in that order. The guard reads the session id
    // `jwt.strategy` sets, so it must come after the JWT guard.
    expect(r.guardNames.indexOf('JwtAuthGuard')).toBeLessThan(r.guardNames.indexOf(GUARD));
  });

  it('every /api/pages/agent-* route is classified: browser-only, or a reasoned read', () => {
    const agentRoutes = routes.map(pathOf).filter((p) => AGENT_ROUTE_RE.test(p) || p.startsWith('? /api/pages/agent-'));
    const unclassified = agentRoutes.filter((p) => !BROWSER_ONLY.includes(p) && !NOT_BROWSER_ONLY.has(p));
    expect(unclassified).toEqual([]);
    for (const [path, reason] of NOT_BROWSER_ONLY) {
      // A real route (so the list cannot go stale), and not one of the gated ones.
      expect([path, agentRoutes.filter((p) => p === path).length]).toEqual([path, 1]);
      expect([path, BROWSER_ONLY.includes(path)]).toEqual([path, false]);
      expect(reason.length).toBeGreaterThan(30);
    }
  });

  it('the routes carrying the guard are EXACTLY the browser-only routes', () => {
    const guarded = routes.filter((r) => r.guardNames.includes(GUARD)).map(pathOf).sort();
    expect(guarded).toEqual([...BROWSER_ONLY].sort());
  });

  it('only the guard’s own file and the controllers that apply it name the class', () => {
    const controllers = routes.filter((r) => r.guardNames.includes(GUARD)).map((r) => r.file.split('\\').join('/'));
    expect(filesReferencing(GUARD)).toEqual(
      [...new Set(['authz/step-up/browser-session.guard.ts', ...controllers])].sort(),
    );
  });
});
