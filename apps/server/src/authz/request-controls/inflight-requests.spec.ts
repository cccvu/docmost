import Fastify from 'fastify';
import { Logger } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  HTTP_INFLIGHT_CHECK_MS,
  HTTP_INFLIGHT_STALE_AFTER_MS,
  InflightRequests,
  installInflightTracking,
} from './inflight-requests';
import { InflightRequestsModule } from './inflight-requests.module';

/**
 * Visibility for a handler that never settles: every HTTP request is counted from `onRequest` until its response
 * closes (or the request aborts), and a periodic check warns `HTTP_INFLIGHT_STALE` with how many requests are older
 * than the threshold and the oldest one's age and route pattern (never a URL, id or header). Nothing is cut: this
 * only reports.
 */
describe('in-flight request tracking', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('reports only requests older than the threshold: their count, the oldest age and its route pattern', () => {
    let now = 1_000;
    const t = new InflightRequests(() => now);
    const a = {};
    const b = {};
    const c = {};
    t.begin(a, 'POST /api/pages/export');
    now += 5_000;
    t.begin(b, 'GET /api/files/:fileId/:fileName');
    now += 10_000;
    t.begin(c, 'POST /api/pages/info');
    expect(t.size).toBe(3);
    expect(t.stale(8_000)).toEqual({ count: 2, oldestMs: 15_000, oldestRoute: 'POST /api/pages/export' });
    t.end(a);
    t.end(a); // idempotent
    expect(t.stale(12_000)).toBeNull(); // b is 10 s old
    expect(t.stale(5_000)).toEqual({ count: 1, oldestMs: 10_000, oldestRoute: 'GET /api/files/:fileId/:fileName' });
    t.end(b);
    t.end(c);
    expect(t.size).toBe(0);
  });

  describe('on a real Fastify instance', () => {
    let release: () => void = () => undefined;
    const build = async (staleAfterMs: number) => {
      const app = Fastify();
      const check = installInflightTracking(app as never, { staleAfterMs, logger: new Logger('Test') });
      app.get('/fast', async () => 'ok');
      app.get('/hang/:id', async () => {
        await new Promise<void>((r) => (release = r));
        return 'late';
      });
      await app.ready();
      return { app, check };
    };

    it('a settled request leaves no entry; a hanging one is reported by route pattern, then cleared once it ends', async () => {
      const { app, check } = await build(0);
      await app.inject({ method: 'GET', url: '/fast' });
      expect(check.tracker.size).toBe(0);
      check.run();
      expect(warn).not.toHaveBeenCalled();

      const hanging = app.inject({ method: 'GET', url: '/hang/secret-id-123' });
      for (let i = 0; i < 50 && check.tracker.size === 0; i++) await new Promise((r) => setImmediate(r));
      expect(check.tracker.size).toBe(1);
      await new Promise((r) => setTimeout(r, 5));
      check.run();
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toMatch(/^HTTP_INFLIGHT_STALE count=1 oldestMs=\d+ oldestRoute=GET \/hang\/:id inflight=1$/);
      expect(line).not.toContain('secret-id-123');

      release();
      await hanging;
      expect(check.tracker.size).toBe(0);
      await app.close();
    });

    it('a client that goes away mid-request clears its entry', async () => {
      const { app, check } = await build(0);
      await app.listen({ port: 0, host: '127.0.0.1' });
      const { port } = app.server.address() as { port: number };
      const ac = new AbortController();
      const req = fetch(`http://127.0.0.1:${port}/hang/x`, { signal: ac.signal }).catch(() => undefined);
      for (let i = 0; i < 200 && check.tracker.size === 0; i++) await new Promise((r) => setTimeout(r, 5));
      expect(check.tracker.size).toBe(1);
      ac.abort();
      await req;
      for (let i = 0; i < 200 && check.tracker.size > 0; i++) await new Promise((r) => setTimeout(r, 5));
      expect(check.tracker.size).toBe(0);
      release();
      await app.close();
    });

    it('below the threshold nothing is logged; the periodic timer is unref\'d and stopped on close', async () => {
      const setSpy = jest.spyOn(global, 'setInterval');
      const clearSpy = jest.spyOn(global, 'clearInterval');
      const { app, check } = await build(60_000);
      const hanging = app.inject({ method: 'GET', url: '/hang/x' });
      for (let i = 0; i < 50 && check.tracker.size === 0; i++) await new Promise((r) => setImmediate(r));
      check.run();
      expect(warn).not.toHaveBeenCalled();
      const timer = setSpy.mock.results[setSpy.mock.results.length - 1].value as NodeJS.Timeout;
      expect(setSpy.mock.calls[setSpy.mock.calls.length - 1][1]).toBe(HTTP_INFLIGHT_CHECK_MS);
      expect(timer.hasRef()).toBe(false);
      release();
      await hanging;
      await app.close();
      expect(clearSpy).toHaveBeenCalledWith(timer);
    });
  });

  it('defaults: a check every 60 s, stale past 20 minutes (above the 900 s receipt bound)', () => {
    expect(HTTP_INFLIGHT_CHECK_MS).toBe(60_000);
    expect(HTTP_INFLIGHT_STALE_AFTER_MS).toBe(20 * 60_000);
  });

  it('the module installs it on the Fastify instance, does nothing without one, and AuthzModule imports it', () => {
    const hooks: string[] = [];
    const instance = { addHook: (name: string) => hooks.push(name) };
    const mod = new InflightRequestsModule({ httpAdapter: { getInstance: () => instance } } as never);
    mod.onModuleInit();
    expect(hooks.sort()).toEqual(['onClose', 'onRequest', 'onRequestAbort', 'onResponse']);
    expect(() => new InflightRequestsModule(undefined).onModuleInit()).not.toThrow();
    const authz = readFileSync(join(__dirname, '..', 'authz.module.ts'), 'utf8');
    expect(authz).toMatch(/imports:\s*\[[\s\S]*\bInflightRequestsModule\b[\s\S]*\]/);
  });
});
