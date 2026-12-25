/**
 * What `trustProxy: true` means on the fastify the fork runs, over a real socket, with main.ts's adapter options, its
 * `fastify-ip` + `request.ip` → `raw.ip` wiring, and the trusted request.ip hook (authz/trusted-ip/) as Nest installs it.
 *
 * `true` is "trust every hop", so Fastify's `request.host`, `hostname`, `protocol`, `port` and `ips` all follow
 * client-supplied X-Forwarded-* headers. That is only safe while no fork code reads them: the fork's consumers read the
 * raw `Host` header instead (origin check, DomainMiddleware's cloud branch, share SEO, the collab adapter). The scan
 * below pins that. `request.port` follows a port in X-Forwarded-Host on fastify 5.12; nothing reads it.
 *
 * The handler-time `request.ip` (and `raw.ip`) is the platform's trusted-proxy walk (`collab-ingress/client-address.ts`),
 * never a header a client chooses: EdgeTrustModule fetches the trust from a stand-in platform, and the stock
 * `ThrottlerGuard` (what the native auth controller uses) and the `@Public` throttler's fallback key on it. The control
 * app, without the hook, shows what `fastify-ip` alone hands handlers.
 */
import { Controller, Get, Req, UseGuards } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import fastifyIp from 'fastify-ip';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { Public } from '../../common/decorators/public.decorator';
import { CollabClientTrust } from '../collab-ingress/client-trust';
import { AUTHZ_MODE } from '../mode/authz-mode';
import { PublicSurfaceThrottlerGuard } from '../route-guard/public-surface-throttler.guard';
import { EdgeTrustModule } from '../trusted-ip/edge-trust.module';
import { TrustedRequestIpInstaller } from '../trusted-ip/trusted-request-ip';

const SRC = join(__dirname, '..', '..');
const HOST = 'wiki.example.com';
const PEER = '127.0.0.1';
const PROXY = '192.0.2.200';
const CLIENT = '198.51.100.7';
const SECRET = 'trust-proxy-spec-secret';
const LIMIT = 3;
const ENV_KEYS = ['PLATFORM_AUTHZ_URL', 'PLATFORM_AUTHZ_SERVICE_SECRET', 'PLATFORM_AUTHZ_TIMEOUT_MS'] as const;
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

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
      ip: req.ip,
      rawHost: req.raw.headers.host,
      rawIp: req.raw.ip,
    };
  }

  @Public()
  @UseGuards(ThrottlerGuard)
  @Get('throttled')
  throttled() {
    return { ok: true };
  }

  @Public()
  @UseGuards(PublicSurfaceThrottlerGuard)
  @Get('public-throttled')
  publicThrottled() {
    return { ok: true };
  }
}

/** AuthzModeModule's shape (a global AUTHZ_MODE), so EdgeTrustModule resolves it as it does in AppModule. */
class AuthzModeStub {}

/** What the stand-in platform serves at GET /authz/edge-trust; null answers 404 (the trust stays unknown). */
let edgeTrust: { trustedProxies: string[]; xffTrusted: boolean } | null = null;
let platform: Server;

async function boot(withHook: boolean): Promise<{ app: NestFastifyApplication; port: number }> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ThrottlerModule.forRoot({ throttlers: [{ name: 'auth', ttl: 60_000, limit: LIMIT }] }),
      { module: AuthzModeStub, global: true, providers: [{ provide: AUTHZ_MODE, useValue: 'remote' }], exports: [AUTHZ_MODE] },
      EdgeTrustModule,
    ],
    controllers: [ProxyProbeController],
    providers: withHook ? [TrustedRequestIpInstaller] : [],
  }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      trustProxy: true,
      routerOptions: { maxParamLength: 1000, ignoreTrailingSlash: true, ignoreDuplicateSlashes: true },
    }),
  );
  app.setGlobalPrefix('api');
  // main.ts, in its order: fastify-ip, then its copy of `request.ip` onto the raw request; then `app.init()` (in main.ts,
  // inside `app.listen`) runs the modules' `onModuleInit`, where the installer adds its hook.
  await app.register(fastifyIp as any);
  app
    .getHttpAdapter()
    .getInstance()
    .addHook('onRequest', (request: any, _reply: unknown, done: () => void) => {
      request.raw.ip = request.ip;
      done();
    });
  await app.init();
  await app.getHttpAdapter().getInstance().listen({ port: 0, host: PEER });
  return { app, port: (app.getHttpServer().address() as AddressInfo).port };
}

function send(port: number, path: string, headers: string[]): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, PEER);
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (c) => (data += c));
    socket.on('error', reject);
    socket.on('end', () => {
      const [head, ...rest] = data.split('\r\n\r\n');
      resolve({ status: Number(head.split(' ')[1]), body: JSON.parse(rest.join('\r\n\r\n')) });
    });
    socket.write([`GET /api/probe/${path} HTTP/1.1`, `Host: ${HOST}`, ...headers, 'Connection: close', '', ''].join('\r\n'));
  });
}

/**
 * The @Public throttler's tracker, spied on before boot: ThrottlerGuard binds `getTracker` once, in its onModuleInit.
 * Calls through; restored in afterAll.
 */
let trackerSpy: jest.SpyInstance;
let hooked: { app: NestFastifyApplication; port: number };
let control: { app: NestFastifyApplication; port: number };
const get = async (headers: string[]) => (await send(hooked.port, 'request', headers)).body;

async function setTrust(value: typeof edgeTrust): Promise<void> {
  edgeTrust = value;
  const trust = hooked.app.get(CollabClientTrust);
  await trust.attempt();
  expect(trust.trust).toEqual(value);
}

beforeAll(async () => {
  trackerSpy = jest.spyOn(PublicSurfaceThrottlerGuard.prototype as any, 'getTracker');
  platform = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/authz/edge-trust' && req.headers['x-authz-service-secret'] === SECRET && edgeTrust) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(edgeTrust));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => platform.listen(0, PEER, () => r()));
  process.env.PLATFORM_AUTHZ_URL = `http://${PEER}:${(platform.address() as AddressInfo).port}`;
  process.env.PLATFORM_AUTHZ_SERVICE_SECRET = SECRET;
  process.env.PLATFORM_AUTHZ_TIMEOUT_MS = '1000';
  hooked = await boot(true);
  control = await boot(false);
});

afterAll(async () => {
  await hooked?.app.close();
  await control?.app.close();
  await new Promise<void>((r) => platform.close(() => r()));
  trackerSpy?.mockRestore();
  for (const k of ENV_KEYS) {
    if (ORIGINAL_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL_ENV[k];
  }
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
      ips: [PEER],
      ip: PEER,
      rawHost: HOST,
      rawIp: PEER,
    });
  });

  it('every hop is trusted: X-Forwarded-Host/-Proto/-For are honoured by Fastify’s getters, never by the raw Host', async () => {
    const res = await get(['X-Forwarded-For: 203.0.113.9, 10.0.0.5', 'X-Forwarded-Host: evil.example', 'X-Forwarded-Proto: https']);
    expect(res).toMatchObject({
      host: 'evil.example',
      hostname: 'evil.example',
      protocol: 'https',
      ips: [PEER, '10.0.0.5', '203.0.113.9'],
      rawHost: HOST,
    });
  });

  it('a port in X-Forwarded-Host reaches request.port, never the raw Host', async () => {
    const res = await get(['X-Forwarded-Host: evil.example:8443']);
    expect(res).toMatchObject({ host: 'evil.example:8443', hostname: 'evil.example', port: 8443, rawHost: HOST });
  });
});

describe('handler-time request.ip is the trusted-proxy walk (production providers, remote mode)', () => {
  const FORGED = ['X-Client-IP: 6.6.6.1', 'X-Real-IP: 6.6.6.2', 'CF-Connecting-IP: 6.6.6.3', 'True-Client-IP: 6.6.6.4', 'X-Forwarded-For: 6.6.6.5'];

  it('trust unknown (the platform answers 404): the socket peer, whatever header a client forges', async () => {
    expect(hooked.app.get(CollabClientTrust).state).toBe('unknown');
    for (const forged of [[], ...FORGED.map((h) => [h]), FORGED]) {
      expect(await get(forged)).toMatchObject({ ip: PEER, rawIp: PEER });
    }
  });

  it('trust unknown: the stock ThrottlerGuard keys on the peer, so a rotating X-Client-IP reaches the limit', async () => {
    const statuses: number[] = [];
    for (let i = 1; i <= LIMIT + 1; i++) statuses.push((await send(hooked.port, 'throttled', [`X-Client-IP: 6.6.7.${i}`])).status);
    expect(statuses).toEqual([...new Array(LIMIT).fill(200), 429]);
  });

  it('control, no hook: fastify-ip hands handlers the forged X-Client-IP, and rotating it never reaches the limit', async () => {
    expect((await send(control.port, 'request', FORGED)).body).toMatchObject({ ip: '6.6.6.1', rawIp: '6.6.6.1' });
    expect((await send(control.port, 'request', [])).body).toMatchObject({ ip: '', rawIp: '' });
    const statuses: number[] = [];
    for (let i = 1; i <= LIMIT + 2; i++) statuses.push((await send(control.port, 'throttled', [`X-Client-IP: 6.6.8.${i}`])).status);
    expect(statuses).toEqual(new Array(LIMIT + 2).fill(200));
  });

  it('trust unknown, no X-Real-IP: the @Public throttler keys every request on the socket peer, never a rotating forged header (#1286)', async () => {
    const trackers = async (port: number, n: number, tag: number) => {
      trackerSpy.mockClear();
      for (let i = 1; i <= n; i++) {
        const res = await send(port, 'public-throttled', [`X-Client-IP: 6.6.${tag}.${i}`, `X-Forwarded-For: 6.7.${tag}.${i}`]);
        expect(res.status).toBe(200);
      }
      return Promise.all(trackerSpy.mock.results.map((r) => r.value as Promise<string>));
    };
    expect(hooked.app.get(CollabClientTrust).state).toBe('unknown');
    expect(control.app.get(CollabClientTrust).state).toBe('unknown');
    expect(await trackers(hooked.port, 4, 9)).toEqual(new Array(4).fill(PEER));
    // control, no hook: the same requests are keyed on the forged X-Client-IP (the test sees the difference)
    expect(await trackers(control.port, 4, 10)).toEqual(['6.6.10.1', '6.6.10.2', '6.6.10.3', '6.6.10.4']);
  });

  it('trust active: the walk’s client, direct or through the trusted proxy; forged headers ignored', async () => {
    await setTrust({ trustedProxies: [PROXY], xffTrusted: true });
    const forged = FORGED.slice(0, 4);
    expect(await get([...forged, `X-Forwarded-For: 6.6.6.5, ${CLIENT}`])).toMatchObject({ ip: CLIENT, rawIp: CLIENT });
    expect(await get([...forged, `X-Forwarded-For: 6.6.6.5, ${CLIENT}, ${PROXY}`])).toMatchObject({ ip: CLIENT, rawIp: CLIENT });
    expect(await get(forged)).toMatchObject({ ip: PEER, rawIp: PEER });
  });

  it('trust active: two X-Forwarded-For lines or a non-IP resolved hop give the peer', async () => {
    await setTrust({ trustedProxies: [PROXY], xffTrusted: true });
    expect(await get(['X-Forwarded-For: 6.6.6.5', `X-Forwarded-For: ${CLIENT}, ${PROXY}`])).toMatchObject({ ip: PEER, rawIp: PEER });
    expect(await get([`X-Forwarded-For: not-an-ip, ${PROXY}`])).toMatchObject({ ip: PEER, rawIp: PEER });
    expect(await get([`X-Forwarded-For: ${CLIENT}:443`])).toMatchObject({ ip: PEER, rawIp: PEER });
  });

  it('xffTrusted: false: the peer, X-Forwarded-For not walked', async () => {
    await setTrust({ trustedProxies: [PROXY], xffTrusted: false });
    expect(await get(['X-Client-IP: 6.6.6.1', `X-Forwarded-For: ${CLIENT}`])).toMatchObject({ ip: PEER, rawIp: PEER });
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
