// The gateway's import graph is heavy and partly ESM (Hocuspocus, RedisSync, ioredis, the collab extensions and the
// CCC collab-ingress modules, which load the editor schema). EVERY module the gateway imports is mocked below, so
// constructing it loads none of that graph and a top-level side effect added anywhere in it cannot reach this spec.
// The last case parses the gateway's imports and fails when one is not mocked here. This spec lives under authz/
// (fork-owned) so it does not add an undocumented file to the upstream-owned collaboration/ tree.
jest.mock('@hocuspocus/server', () => ({
  __mockedForGatewaySpec: true,
  Hocuspocus: jest.fn().mockImplementation(() => ({
    configuration: { extensions: [] as unknown[] },
  })),
}));
jest.mock('ws', () => ({ __mockedForGatewaySpec: true }));

const handleEvent = jest.fn((..._a: unknown[]) => 'ROUTED');
const mockHarden = jest.fn((client: unknown, _label: string) => client);
jest.mock('../../collaboration/extensions/redis-sync', () => ({
  __mockedForGatewaySpec: true,
  // As the real one: RedisSync works on two duplicate()s of the client it is given.
  RedisSyncExtension: jest.fn().mockImplementation((cfg: { redis: { duplicate: () => unknown } }) => {
    cfg.redis.duplicate();
    cfg.redis.duplicate();
    return { onConfigure: jest.fn(), handleEvent: (...a: unknown[]) => handleEvent(...a) };
  }),
}));
jest.mock('../../collaboration/extensions/redis-sync/redis-sync.types', () => ({
  __mockedForGatewaySpec: true,
  toWebRequest: jest.fn(),
}));
jest.mock('../../collaboration/extensions/redis-sync/ws-socket-wrapper', () => ({
  __mockedForGatewaySpec: true,
  WsSocketWrapper: class {},
}));
jest.mock('../../collaboration/extensions/authentication.extension', () => ({
  __mockedForGatewaySpec: true,
  AuthenticationExtension: class {},
}));
jest.mock('../../collaboration/extensions/persistence.extension', () => ({
  __mockedForGatewaySpec: true,
  PersistenceExtension: class {},
}));
jest.mock('../../collaboration/extensions/logger.extension', () => ({
  __mockedForGatewaySpec: true,
  LoggerExtension: class {},
}));
jest.mock('../../collaboration/adapter/collab-ws.adapter', () => ({
  __mockedForGatewaySpec: true,
  CollabWsAdapter: class {},
}));
jest.mock('../../collaboration/collaboration.handler', () => ({
  __mockedForGatewaySpec: true,
  CollaborationHandler: class {},
}));
jest.mock('../../integrations/environment/environment.service', () => ({
  __mockedForGatewaySpec: true,
  EnvironmentService: class {},
}));
jest.mock('../../common/helpers', () => ({
  __mockedForGatewaySpec: true,
  createRetryStrategy: jest.fn(),
  parseRedisUrl: jest.fn(() => ({ host: 'h', port: 6379, password: '', db: 0 })),
}));
jest.mock('ioredis', () => ({
  __esModule: true,
  __mockedForGatewaySpec: true,
  default: jest.fn().mockImplementation(() => ({ disconnect: jest.fn(), duplicate: jest.fn(() => ({})) })),
}));
jest.mock('../redis/redis-client-hardening', () => ({
  __mockedForGatewaySpec: true,
  harden: (client: unknown, label: string) => mockHarden(client, label),
  REDIS_CLIENT_HARDENING: {},
}));
jest.mock('msgpackr', () => ({ __mockedForGatewaySpec: true, pack: jest.fn(), unpack: jest.fn() }));
jest.mock('nanoid', () => ({ __mockedForGatewaySpec: true, nanoid: () => 'test' }));
jest.mock('../collab/disconnect-user-connections', () => ({
  __mockedForGatewaySpec: true,
  disconnectUserConnections: jest.fn(),
}));
jest.mock('../collab-ingress/collab-update-guard.extension', () => ({
  __mockedForGatewaySpec: true,
  CollabUpdateGuardExtension: class {
    setTableSequencerLease() {}
  },
}));
jest.mock('../collab-ingress/limits', () => ({ __mockedForGatewaySpec: true, COLLAB_HOCUSPOCUS_OPTIONS: {} }));
jest.mock('../collab-ingress/socket-bounds', () => ({ __mockedForGatewaySpec: true, CollabSocketBounds: class {} }));
jest.mock('../collab-ingress/collab-quiesce', () => ({
  __mockedForGatewaySpec: true,
  bindCollabDrain: jest.fn(),
  liftCollabQuiesce: jest.fn(),
  runCollabDrain: jest.fn(),
}));

import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import * as path from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';
import { CollaborationGateway } from '../../collaboration/collaboration.gateway';

/**
 * #344 — the NARROWEST fail-fast for COLLAB_DISABLE_REDIS (single-node standalone).
 *
 * Custom collaboration events are registered ONLY on the RedisSync extension, so with Redis disabled
 * `handleYjsEvent` cannot route them. That is tolerable for best-effort events and for the #282 seams
 * (whose callers fail closed on `undefined` → 503), but NOT for `updatePageContent`: `PageService.update`
 * ignores its void result, so a REST/`/v1` content write would return a false 200 while persisting nothing.
 * The guard fails that one write loudly, with the same 503 as the #282 seams, and leaves the supported
 * standalone mode — and interactive editing, which never uses this method — untouched.
 */
describe('CollaborationGateway.handleYjsEvent routing guard (#344)', () => {
  const makeGateway = (collabDisableRedis: boolean) => {
    const env = {
      getRedisUrl: () => 'redis://localhost:6379',
      isCollabDisableRedis: () => collabDisableRedis,
    };
    const handler = { getHandlers: jest.fn(() => ({})) };
    const bounds = { userConnectionsExtension: {}, quietAuthRefusals: (ext: unknown) => ext };
    return new CollaborationGateway(
      {} as never, // authentication extension
      {} as never, // persistence extension
      {} as never, // logger extension
      env as never,
      handler as never,
      bounds as never,
    );
  };

  beforeEach(() => handleEvent.mockClear());

  describe('with Redis DISABLED (standalone)', () => {
    it('refuses updatePageContent with a 503 (the false-200 write is failed loudly, not silently no-op)', () => {
      const gw = makeGateway(true);
      let thrown: unknown;
      try {
        gw.handleYjsEvent('updatePageContent', 'page.1', {} as never);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ServiceUnavailableException);
      expect((thrown as ServiceUnavailableException).getStatus()).toBe(503);
      expect((thrown as Error).message).toMatch(/COLLAB_DISABLE_REDIS/);
    });

    it('does NOT throw for a best-effort event — standalone mode is preserved', () => {
      const gw = makeGateway(true);
      // flushPageContent returns undefined (redisSync is null) and must not become a hard error; its caller
      // reads undefined as "not flushed".
      expect(gw.handleYjsEvent('flushPageContent', 'page.1', {} as never)).toBeUndefined();
    });
  });

  describe('with Redis ENABLED (normal deployment)', () => {
    it('routes updatePageContent through RedisSync, never throwing', () => {
      const gw = makeGateway(false);
      expect(gw.handleYjsEvent('updatePageContent', 'page.1', {} as never)).toBe('ROUTED');
      expect(handleEvent).toHaveBeenCalledWith('updatePageContent', 'page.1', {});
    });
  });

  // wiki-v2 #724: the seed client only seeds RedisSync's duplicate()s, so the gateway hardens it and closes it after them.
  describe('the RedisSync seed client (wiki-v2 #724)', () => {
    it('is hardened, handed to RedisSync, and disconnected after RedisSync duplicated it', () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const RedisClient = require('ioredis').default as jest.Mock;
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { RedisSyncExtension } = require('../../collaboration/extensions/redis-sync');
      RedisClient.mockClear();
      mockHarden.mockClear();
      makeGateway(false);
      expect(RedisClient).toHaveBeenCalledTimes(1);
      const seed = RedisClient.mock.results[0].value as { disconnect: jest.Mock; duplicate: jest.Mock };
      const calls = (RedisSyncExtension as jest.Mock).mock.calls;
      expect(calls[calls.length - 1][0].redis).toBe(seed);
      expect(mockHarden).toHaveBeenCalledWith(seed, 'collab-seed');
      expect(seed.duplicate).toHaveBeenCalledTimes(2);
      expect(seed.disconnect).toHaveBeenCalledTimes(1);
      expect(seed.disconnect.mock.invocationCallOrder[0]).toBeGreaterThan(
        Math.max(...seed.duplicate.mock.invocationCallOrder),
      );
    });
  });

  // #345 defect 3 — pin the durability config. Hocuspocus only flushes a PENDING debounced store on the last
  // client disconnect when `unloadImmediately` is true (its onClose calls `executeNow`); with `false` it waits
  // out the 10s/45s timer, so a restart in that window loses unsaved edits. This locks the value so a future
  // edit can't silently flip it back to the (lossy) upstream override. The flush-on-disconnect behavior itself
  // is upstream Hocuspocus and is covered there.
  describe('persistence durability config (#345)', () => {
    it('constructs Hocuspocus with unloadImmediately:true', () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { Hocuspocus } = require('@hocuspocus/server');
      (Hocuspocus as jest.Mock).mockClear();
      makeGateway(true);
      const calls = (Hocuspocus as jest.Mock).mock.calls;
      const cfg = calls[calls.length - 1][0];
      expect(cfg).toMatchObject({ unloadImmediately: true });
    });
  });

  describe('the mock graph is complete', () => {
    /** Imports this spec deliberately leaves real: Node built-ins and the light Nest decorators/exceptions. */
    const REAL = new Set(['@nestjs/common']);
    const GATEWAY = path.resolve(__dirname, '../../collaboration/collaboration.gateway.ts');

    it('every module the gateway imports is mocked here (a new import fails until it is)', () => {
      const source = readFileSync(GATEWAY, 'utf8');
      const specifiers = [...source.matchAll(/^import\s[\s\S]*?\sfrom\s+'([^']+)';|^import\s+'([^']+)';/gm)].map(
        (m) => m[1] ?? m[2],
      );
      expect(specifiers.length).toBeGreaterThan(15); // the parse found the import block, not nothing
      const unmocked = specifiers.filter((spec) => {
        if (REAL.has(spec) || spec.startsWith('node:') || builtinModules.includes(spec)) return false;
        const fromHere = spec.startsWith('.')
          ? `./${path.relative(__dirname, path.resolve(path.dirname(GATEWAY), spec))}`
          : spec;
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        return require(fromHere)?.__mockedForGatewaySpec !== true;
      });
      expect(unmocked).toEqual([]);
    });
  });
});
