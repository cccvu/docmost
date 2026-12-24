import {
  Controller,
  Get,
  Logger,
  Module,
  OnModuleInit,
  Res,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import fastify, { type FastifyReply } from 'fastify';
import { Test } from '@nestjs/testing';
import { ResponseHeadersModule } from './response-headers.module';
import { RESPONSE_SECURITY_HEADERS } from './response-headers';
import { DOCUMENT_CACHE_CONTROL, registerClientStatic } from './client-static';

/**
 * CCC (#319, #62). Boots a REAL Fastify through Nest so the assertion is behavioural: the header is on the
 * wire, not merely present in a table. A table-only test would pass while the hook was never installed.
 */

@Controller()
class ProbeController {
  @Get('probe')
  probe() {
    return { ok: true };
  }

  @Get('own-header')
  ownHeader(@Res({ passthrough: true }) reply: FastifyReply) {
    // A route that has its own reason for a different value (Docmost does this for attachment CSP and the
    // frame header). The hook must not clobber it.
    reply.header('Referrer-Policy', 'no-referrer');
    return { ok: true };
  }

  @Get('own-csp')
  ownCsp(@Res({ passthrough: true }) reply: FastifyReply) {
    // Models the attachment route, which sends its own CSP (`object-src 'self'` so a browser's PDF viewer,
    // a plugin, still renders an inline file). The baseline must never replace it.
    reply.header(
      'Content-Security-Policy',
      "base-uri 'none'; object-src 'self'; default-src 'self'",
    );
    return { ok: true };
  }

  @Get('attachment')
  attachment(@Res() reply: FastifyReply) {
    // Models the attachment serve (sendFileResponse): its own CSP and Content-Type, a stream body.
    reply
      .header(
        'Content-Security-Policy',
        "base-uri 'none'; object-src 'self'; default-src 'self';",
      )
      .headers({
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'private, max-age=3600',
      })
      .send(
        Readable.from([
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
        ]),
      );
  }

  @Get('html-doc')
  htmlDoc(@Res() reply: FastifyReply) {
    // Models the public share document: HTML sent with no Cache-Control of its own.
    reply.type('text/html').send('<!doctype html><title>x</title>');
  }

  @Get('html-own-cache')
  htmlOwnCache(@Res() reply: FastifyReply) {
    reply
      .header('Cache-Control', 'private, max-age=60')
      .type('text/html')
      .send('<!doctype html><title>x</title>');
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

describe('ResponseHeadersModule', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ResponseHeadersModule, ProbeModule],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('sets every declared header on a normal response', async () => {
    const res = await app.inject({ method: 'GET', url: '/probe' });
    expect(res.statusCode).toBe(200);
    for (const [name, value] of RESPONSE_SECURITY_HEADERS) {
      expect(res.headers[name.toLowerCase()]).toBe(value);
    }
  });

  it('sets them on a 404 too — the SPA fallback and error paths are responses like any other', async () => {
    const res = await app.inject({ method: 'GET', url: '/no-such-route' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['referrer-policy']).toBe(
      'strict-origin-when-cross-origin',
    );
  });

  it('never overwrites a header a route set for itself', async () => {
    const res = await app.inject({ method: 'GET', url: '/own-header' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
  });

  it('declares the baseline Content-Security-Policy exactly: object-src and base-uri only', () => {
    // A full allowlist is declined on purpose (see response-headers.ts); these two directives reach no
    // surface the SPA uses, so they cannot break one.
    const map = new Map(RESPONSE_SECURITY_HEADERS.map(([k, v]) => [k, v]));
    expect(map.get('Content-Security-Policy')).toBe(
      "object-src 'none'; base-uri 'none'",
    );
  });

  it("never replaces a route's own Content-Security-Policy (the attachment route's)", async () => {
    const res = await app.inject({ method: 'GET', url: '/own-csp' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toBe(
      "base-uri 'none'; object-src 'self'; default-src 'self'",
    );
  });

  describe('HTML documents get the no-store document policy when they set none (#715)', () => {
    it('text/html with no Cache-Control gets DOCUMENT_CACHE_CONTROL', async () => {
      const res = await app.inject({ method: 'GET', url: '/html-doc' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/^text\/html/);
      expect(res.headers['cache-control']).toBe(DOCUMENT_CACHE_CONTROL);
    });

    it('text/html with its own Cache-Control keeps it', async () => {
      const res = await app.inject({ method: 'GET', url: '/html-own-cache' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('private, max-age=60');
    });

    it('a JSON response is left alone', async () => {
      const res = await app.inject({ method: 'GET', url: '/probe' });
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      expect(res.headers['cache-control']).toBeUndefined();
    });
  });

  it('sends X-Content-Type-Options: nosniff on the attachment serve, keeping its own CSP and type', async () => {
    const res = await app.inject({ method: 'GET', url: '/attachment' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-type']).toBe('image/svg+xml');
    expect(res.headers['content-security-policy']).toBe(
      "base-uri 'none'; object-src 'self'; default-src 'self';",
    );
  });

  it('declares Referrer-Policy as strict-origin-when-cross-origin, NOT no-referrer', () => {
    // no-referrer would send a same-origin form POST as `Origin: null` and strip the Referer that both origin
    // checks (the platform's OriginCheckGuard and this engine's authz/origin-check) read (#657).
    const map = new Map(RESPONSE_SECURITY_HEADERS.map(([k, v]) => [k, v]));
    expect(map.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
  });
});

/**
 * The reason the headers ride an `onSend` hook at all: `@fastify/static` answers outside Nest's interceptor
 * pipeline, from a stream, so only a hook sees those responses. Registered the way `StaticModule` does it,
 * after `ResponseHeadersModule` in the same app.
 */
describe('ResponseHeadersModule on @fastify/static responses', () => {
  let app: NestFastifyApplication;
  let root: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'response-headers-static-'));
    writeFileSync(
      join(root, 'index.html'),
      '<!doctype html><title>spa</title>',
    );
    writeFileSync(join(root, 'app.js'), 'console.log(1);');

    @Module({})
    class StaticProbeModule implements OnModuleInit {
      constructor(private readonly host: HttpAdapterHost) {}
      async onModuleInit() {
        await registerClientStatic(this.host.httpAdapter.getInstance(), root, join(root, 'index-template.html'));
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [ResponseHeadersModule, StaticProbeModule],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('puts every declared header on a served HTML document and on a served asset', async () => {
    for (const url of ['/index.html', '/app.js']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      for (const [name, value] of RESPONSE_SECURITY_HEADERS) {
        expect([url, res.headers[name.toLowerCase()]]).toEqual([url, value]);
      }
    }
  });

  it('serves the script with its exact type and nosniff, so the browser still runs it', async () => {
    const res = await app.inject({ method: 'GET', url: '/app.js' });
    expect(res.headers['content-type']).toMatch(/^application\/javascript\b/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it("keeps the static route's own Cache-Control for the HTML document", async () => {
    const res = await app.inject({ method: 'GET', url: '/index.html' });
    expect(res.headers['cache-control']).toBe(DOCUMENT_CACHE_CONTROL);
  });
});

describe('ResponseHeadersModule fails soft only for an instance that is already started', () => {
  const hostWith = (instance: unknown) =>
    ({
      httpAdapter: { getInstance: () => instance },
    }) as unknown as HttpAdapterHost;
  let logError: jest.SpyInstance;

  beforeEach(() => {
    logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });
  afterEach(() => logError.mockRestore());

  it('logs RESPONSE_HEADERS_NOT_INSTALLED at error level when Fastify is already started, and boots on', async () => {
    const instance = fastify();
    await instance.ready();
    try {
      expect(() =>
        new ResponseHeadersModule(hostWith(instance)).onModuleInit(),
      ).not.toThrow();
      expect(logError).toHaveBeenCalledTimes(1);
      const [line] = logError.mock.calls[0];
      expect(line).toMatch(/^RESPONSE_HEADERS_NOT_INSTALLED: /);
      expect(line).toContain('Fastify instance is already listening');
      for (const [name] of RESPONSE_SECURITY_HEADERS)
        expect(line).toContain(name);
    } finally {
      await instance.close();
    }
  });

  it.each([
    [
      'another Fastify refusal',
      Object.assign(new Error('bad hook'), {
        code: 'FST_ERR_HOOK_INVALID_ASYNC_HANDLER',
      }),
    ],
    ['an error without a code', new Error('boom')],
  ])('rethrows %s and logs nothing', (_label, error) => {
    const instance = {
      addHook: () => {
        throw error;
      },
    };
    expect(() =>
      new ResponseHeadersModule(hostWith(instance)).onModuleInit(),
    ).toThrow(error);
    expect(logError).not.toHaveBeenCalled();
  });

  it('does nothing without a Fastify adapter', () => {
    expect(() =>
      new ResponseHeadersModule(hostWith(undefined)).onModuleInit(),
    ).not.toThrow();
  });
});
