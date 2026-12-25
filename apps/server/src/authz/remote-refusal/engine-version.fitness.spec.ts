import { join } from 'path';
import { handlerCalls, scanRoutes } from '../route-guard/static-route-scan';
import { REMOTE_REFUSAL_FAMILIES, routesOf } from './remote-refusal.table';

/**
 * Engine version FITNESS TEST — NOT upstream Docmost code.
 *
 * In remote mode the `engineVersion` family refuses the engine's build-version route: the build version and the
 * upstream release check are operator information, and the handler makes an outbound request with no timeout. The
 * routes whose handler calls `getVersion(` are EXACTLY the refused keys, both ways, so a new route that reaches the
 * version service, or a renamed handler (its key would silently stop matching), fails RED here.
 */
const SRC_ROOT = join(__dirname, '..', '..'); // .../apps/server/src

export const ENGINE_VERSION_RE = /\.getVersion\s*\(/;

describe('the engine version route is refused in remote', () => {
  const routes = scanRoutes(SRC_ROOT);
  const key = (r: { controller: string; handler: string }) => `${r.controller}.${r.handler}`;
  const refused = routesOf('engineVersion');

  it('scans a meaningful tree (guards against a silently-empty scan)', () => {
    expect(routes.length).toBeGreaterThanOrEqual(80);
    expect([...refused]).toEqual(['VersionController.getVersion']);
  });

  it('the routes that call getVersion are EXACTLY the refused engineVersion keys', () => {
    const reaching = routes.filter((r) => handlerCalls(r, ENGINE_VERSION_RE)).map(key).sort();
    expect(reaching).toEqual([...refused].sort());
  });

  it('is a privileged signal (the SPA never calls the route)', () => {
    expect(REMOTE_REFUSAL_FAMILIES.find((f) => f.id === 'engineVersion')!.privilegedSignal).toBe(true);
  });
});

describe('the engine version tell (meta-guard)', () => {
  it.each([['return this.versionService.getVersion();'], ['await this.versionService\n  .getVersion ()']])(
    'matches %s',
    (text) => {
      expect(ENGINE_VERSION_RE.test(text)).toBe(true);
    },
  );

  it.each([['async getVersion() {'], ['this.versionService.getVersionInfo()']])('does not match %s', (text) => {
    expect(ENGINE_VERSION_RE.test(text)).toBe(false);
  });
});
