import Fastify from 'fastify';
import { connect } from 'net';
import { Logger } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  HTTP_INFLIGHT_CHECK_MS,
  HTTP_INFLIGHT_STALE_AFTER_MS,
  HTTP_INFLIGHT_STALE_LOG,
  InflightRequests,
  installInflightTracking,
} from './inflight-requests';
import { InflightRequestsModule } from './inflight-requests.module';

/**
 * Visibility for a handler that never settles: every HTTP request is counted from `onRequest` until its handler settles
 * (`onSend`, which still fires after the client has gone; `onResponse` as a backstop). A client disconnect only marks the
 * entry. A periodic check warns `HTTP_INFLIGHT_STALE` with a JSON summary (all in flight, the oldest age and route
 * pattern, and whether its client left), never a URL, id or header. Nothing is cut: this only reports.
 */
describe('in-flight request tracking', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('reports while the oldest request is past the threshold: all in flight, the oldest age, route and abort mark', () => {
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
    expect(t.stale(20_000)).toBeNull(); // the oldest is 15 s old
    expect(t.stale(8_000)).toEqual({
      count: 3,
      oldestAgeMs: 15_000,
      oldestRoute: 'POST /api/pages/export',
      aborted: false,
      abortedCount: 0,
    });
    t.abort(a);
    t.abort(a); // counted once
    t.abort(c);
    expect(t.stale(8_000)).toMatchObject({ count: 3, aborted: true, abortedCount: 2 });
    t.end(a);
    t.end(a); // idempotent
    expect(t.stale(12_000)).toBeNull(); // b is 10 s old
    expect(t.stale(5_000)).toEqual({
      count: 2,
      oldestAgeMs: 10_000,
      oldestRoute: 'GET /api/files/:fileId/:fileName',
      aborted: false,
      abortedCount: 1,
    });
    t.end(c);
    t.abort(c); // already settled: a no-op
    t.end(b);
    expect(t.size).toBe(0);
    expect(t.stale(0)).toBeNull();
  });

  describe('on a real Fastify instance', () => {
    let release: () => void = () => undefined;
    beforeEach(() => {
      release = () => undefined;
    });
    /** Polls (up to 5 s) until `cond` holds; the tracker is updated by socket events, not synchronously. */
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 1_000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
      expect(cond()).toBe(true);
    };
    const build = async (staleAfterMs: number) => {
      const app = Fastify();
      const check = installInflightTracking(app as never, { staleAfterMs, logger: new Logger('Test') });
      app.get('/fast', async () => 'ok');
      app.post('/echo', async (req) => req.body ?? null);
      app.get('/throw-late/:id', async () => {
        await new Promise<void>((r) => (release = r));
        throw new Error('handler failed after the client left');
      });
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
      await until(() => check.tracker.size === 1);
      await new Promise((r) => setTimeout(r, 5));
      check.run();
      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toMatch(/^HTTP_INFLIGHT_STALE \{/);
      expect(JSON.parse(line.slice('HTTP_INFLIGHT_STALE '.length))).toEqual({
        count: 1,
        oldestAgeMs: expect.any(Number),
        oldestRoute: 'GET /hang/:id',
        aborted: false,
        abortedCount: 0,
      });
      expect(line).not.toContain('secret-id-123');

      release();
      await hanging;
      expect(check.tracker.size).toBe(0);
      await app.close();
    });

    it('a handler still hung after its client left stays counted, marked aborted, until it settles', async () => {
      const { app, check } = await build(0);
      try {
        await app.listen({ port: 0, host: '127.0.0.1' });
        const { port } = app.server.address() as { port: number };
        const ac = new AbortController();
        const req = fetch(`http://127.0.0.1:${port}/hang/x`, { signal: ac.signal }).catch(() => undefined);
        await until(() => check.tracker.size === 1);
        ac.abort();
        await req;
        await until(() => check.tracker.stale(-1)?.aborted === true);
        expect(check.tracker.size).toBe(1);
        check.run();
        expect(JSON.parse(String(warn.mock.calls[0][0]).slice('HTTP_INFLIGHT_STALE '.length))).toMatchObject({
          count: 1,
          oldestRoute: 'GET /hang/:id',
          aborted: true,
          abortedCount: 1,
        });
        release(); // the handler finally returns into a closed socket: onSend still fires and clears it
        await until(() => check.tracker.size === 0);
      } finally {
        release();
        await app.close();
      }
    });

    it('a handler that throws after its client left clears its entry once the error response is sent', async () => {
      const { app, check } = await build(0);
      try {
        await app.listen({ port: 0, host: '127.0.0.1' });
        const { port } = app.server.address() as { port: number };
        const ac = new AbortController();
        const req = fetch(`http://127.0.0.1:${port}/throw-late/x`, { signal: ac.signal }).catch(() => undefined);
        await until(() => check.tracker.size === 1);
        ac.abort();
        await req;
        await until(() => check.tracker.stale(-1)?.aborted === true);
        expect(check.tracker.size).toBe(1); // still running: counted, marked aborted
        release(); // the handler now rejects: the error reply goes through onSend and settles the entry
        await until(() => check.tracker.size === 0);
        expect(check.tracker.stale(-1)).toBeNull();
      } finally {
        release();
        await app.close();
      }
    });

    it('a request body cut off mid-stream leaves no entry behind', async () => {
      const { app, check } = await build(0);
      try {
        await app.listen({ port: 0, host: '127.0.0.1' });
        const { port } = app.server.address() as { port: number };
        const socket = connect(port, '127.0.0.1');
        socket.on('error', () => undefined);
        await new Promise<void>((r) => socket.once('connect', () => r()));
        // Announce 1000 body bytes, send 5, then drop the connection.
        socket.write(
          'POST /echo HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"a":1',
        );
        await until(() => check.tracker.size === 1); // counted from onRequest, while the body streams
        socket.destroy();
        await until(() => check.tracker.size === 0);
        expect(check.tracker.stale(-1)).toBeNull();
        // The server is still healthy and counts a following request normally.
        await app.inject({ method: 'GET', url: '/fast' });
        expect(check.tracker.size).toBe(0);
      } finally {
        await app.close();
      }
    });

    it('below the threshold nothing is logged; the periodic timer is unref\'d and stopped on close', async () => {
      const setSpy = jest.spyOn(global, 'setInterval');
      const clearSpy = jest.spyOn(global, 'clearInterval');
      const { app, check } = await build(60_000);
      const hanging = app.inject({ method: 'GET', url: '/hang/x' });
      await until(() => check.tracker.size === 1);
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

  it('defaults: a check every 60 s, stale past 20 minutes (above the 900 s receipt bound); the platform\'s token', () => {
    expect(HTTP_INFLIGHT_STALE_LOG).toBe('HTTP_INFLIGHT_STALE');
    expect(HTTP_INFLIGHT_CHECK_MS).toBe(60_000);
    expect(HTTP_INFLIGHT_STALE_AFTER_MS).toBe(20 * 60_000);
  });

  it('the module installs it on the Fastify instance, does nothing without one, and AuthzModule imports it', () => {
    const hooks: string[] = [];
    const instance = { addHook: (name: string) => hooks.push(name) };
    const mod = new InflightRequestsModule({ httpAdapter: { getInstance: () => instance } } as never);
    mod.onModuleInit();
    expect(hooks.sort()).toEqual(['onClose', 'onRequest', 'onRequestAbort', 'onResponse', 'onSend']);
    expect(() => new InflightRequestsModule(undefined).onModuleInit()).not.toThrow();
    const authz = readFileSync(join(__dirname, '..', 'authz.module.ts'), 'utf8');
    expect(authz).toMatch(/imports:\s*\[[\s\S]*\bInflightRequestsModule\b[\s\S]*\]/);
  });
});
