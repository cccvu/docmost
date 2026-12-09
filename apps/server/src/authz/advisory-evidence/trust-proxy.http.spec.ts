/**
 * wiki-v2 #967: what `trustProxy: true` means on the fastify the fork runs (the root override pins 5.12.8, from 5.8.5),
 * over a real socket, with main.ts's adapter options and its `fastify-ip` + `request.ip` → `raw.ip` wiring.
 *
 * `true` is "trust every hop" on both versions (only a NUMERIC trustProxy changed meaning between them, see the
 * platform's trust-proxy.ts), so Fastify's `request.host`, `hostname`, `protocol`, `port` and `ips` all follow
 * client-supplied X-Forwarded-* headers. That is only safe while no fork code reads them: the fork's consumers read the
 * raw `Host` header instead (origin check, DomainMiddleware's cloud branch, share SEO, the collab adapter), and the
 * client address comes from the platform's trust list (`collab-ingress/client-address.ts`). The scan below pins that.
 * The one difference measured between 5.8.5 and 5.12.8 on these inputs: `request.port` follows a port in
 * X-Forwarded-Host on 5.12.8 (5.8.5 answered null). Nothing reads it.
 */
import { Controller, Get, Req } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import fastifyIp from 'fastify-ip';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { Public } from '../../common/decorators/public.decorator';

const SRC = join(__dirname, '..', '..');
const HOST = 'wiki.example.com';

@Controller('probe')
class ProxyProbeController {
  @Public()
  @Get('request')
  read(@Req() req: any) {
    return {
      host: req.host,
      hostname: req.hostname,
      protocol: req.protocol,
      port: req.port ?? null,
      ips: req.ips,
      rawHost: req.raw.headers.host,
      rawIp: req.raw.ip,
    };
  }
}

let app: NestFastifyApplication;
let port: number;

function get(headers: string[]): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (c) => (data += c));
    socket.on('error', reject);
    socket.on('end', () => resolve(JSON.parse(data.split('\r\n\r\n').slice(1).join('\r\n\r\n'))));
    socket.write([`GET /api/probe/request HTTP/1.1`, `Host: ${HOST}`, ...headers, 'Connection: close', '', ''].join('\r\n'));
  });
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ controllers: [ProxyProbeController] }).compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      trustProxy: true,
      routerOptions: { maxParamLength: 1000, ignoreTrailingSlash: true, ignoreDuplicateSlashes: true },
    }),
  );
  app.setGlobalPrefix('api');
  // main.ts registers fastify-ip, then copies `request.ip` onto the raw request for the audit context.
  await app.register(fastifyIp as any);
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', (request: any, _reply: unknown, done: () => void) => {
      request.raw.ip = request.ip;
      done();
    });
  await app.init();
  await app.getHttpAdapter().getInstance().listen({ port: 0, host: '127.0.0.1' });
  port = (app.getHttpServer().address() as AddressInfo).port;
});

afterAll(async () => {
  await app?.close();
});

describe('trustProxy: true on fastify 5.12 (main.ts options, real socket)', () => {
  it('main.ts still passes trustProxy: true and registers fastify-ip before copying request.ip', () => {
    const src = readFileSync(join(SRC, 'main.ts'), 'utf8');
    expect(src).toMatch(/new FastifyAdapter\(\{\s*trustProxy: true,/);
    expect(src).toContain('await app.register(fastifyIp);');
    expect(src).toContain('(request.raw as any).ip = request.ip;');
  });

  it('with no forwarding headers, everything is the socket and the Host header', async () => {
    expect(await get([])).toEqual({
      host: HOST,
      hostname: HOST,
      protocol: 'http',
      port: null,
      ips: ['127.0.0.1'],
      rawHost: HOST,
      rawIp: '',
    });
  });

  it('every hop is trusted: X-Forwarded-Host/-Proto/-For are honoured by Fastify’s getters, never by the raw Host', async () => {
    const res = await get(['X-Forwarded-For: 203.0.113.9, 10.0.0.5', 'X-Forwarded-Host: evil.example', 'X-Forwarded-Proto: https']);
    expect(res).toMatchObject({
      host: 'evil.example',
      hostname: 'evil.example',
      protocol: 'https',
      ips: ['127.0.0.1', '10.0.0.5', '203.0.113.9'],
      rawHost: HOST,
    });
  });

  it('a port in X-Forwarded-Host now reaches request.port (5.12; 5.8.5 answered null), never the raw Host', async () => {
    const res = await get(['X-Forwarded-Host: evil.example:8443']);
    expect(res).toMatchObject({ host: 'evil.example:8443', hostname: 'evil.example', port: 8443, rawHost: HOST });
  });

  it('fastify-ip’s address (the audit context’s raw.ip) follows its own header order, unchanged by the bump', async () => {
    const res = await get(['X-Forwarded-For: 203.0.113.9', 'X-Real-IP: 198.51.100.7', 'X-Client-IP: 192.0.2.1']);
    expect(res.rawIp).toBe('192.0.2.1');
  });
});

describe('no fork code reads the X-Forwarded-* derived Fastify getters', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      if (name === 'node_modules' || name === 'ee') return [];
      if (statSync(p).isDirectory()) return files(p);
      return /\.ts$/.test(name) && !/\.spec\.ts$/.test(name) ? [p] : [];
    });
  // `req.host`, `request.hostname`, `req.protocol`, `request.port`, `req.ips` (and optional-chained forms). A raw
  // header read (`req.headers.host`, `req.raw.headers.host`) does not match.
  // Comments name the getters to warn against them; only code counts.
  const withoutComments = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const GETTER = /\b(?:req|request)\s*\??\.\s*(host|hostname|protocol|port|ips)\b/g;

  it('the scan sees the server tree', () => {
    expect(files(SRC).length).toBeGreaterThan(500);
  });

  it('none, outside specs', () => {
    const hits = files(SRC).flatMap((f) =>
      [...withoutComments(readFileSync(f, 'utf8')).matchAll(GETTER)].map((m) => `${relative(SRC, f)}: ${m[0]}`),
    );
    expect(hits).toEqual([]);
  });

  it('the pattern catches each getter (anti-vacuity)', () => {
    for (const s of ['req.host', 'request.hostname', 'req?.protocol', 'request.port', 'req.ips']) {
      expect(s.match(GETTER)).not.toBeNull();
    }
    for (const s of ['req.headers.host', 'req.raw.headers.host', 'request.headers.host', 'url.host']) {
      expect(s.match(GETTER)).toBeNull();
    }
  });
});
