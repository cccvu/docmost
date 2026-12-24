/**
 * wiki-v2 #967: runtime evidence for the accepted `@fastify/static` advisory GHSA-83w8-p2f5-377r on the fork's client
 * root. The advisory is a route-guard bypass: `..` / `%2E%2E` segments make find-my-way match the static catch-all
 * instead of a guarded route, and @fastify/send then collapses them. It needs a guard or hook scoped to a static
 * prefix; the fork has none, and it registers the client build with `wildcard: false` (one route per file).
 *
 * Boots the REAL `registerClientStatic` (authz/http-headers/client-static.ts) and a stand-in for upstream's `*` SPA
 * fallback (static.module.ts) on a real Fastify with main.ts's router options, over a real socket (so nothing
 * normalizes the request target on the way in), and sends traversal and encoded variants. Every answer must be a
 * public file of the build (the fallback's index.html counts) or a refusal (4xx), never a file outside the build
 * root, a dotfile, the pristine `index-template.html`, or a precompressed sibling as a file of its own.
 */
import { Module, OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import { registerClientStatic } from '../http-headers/client-static';

const PUBLIC = {
  index: '<!doctype html><html><body>PUBLIC_INDEX</body></html>',
  asset: `/* PUBLIC_ASSET */ ${'export const a = 1;\n'.repeat(50)}`,
  locale: '{"PUBLIC_LOCALE":"en"}',
  fallback: '<html>PUBLIC_FALLBACK</html>',
};
const SECRETS = {
  outside: 'SECRET_OUTSIDE_ROOT',
  sibling: 'SECRET_SIBLING_DIR',
  dotenv: 'SECRET_DOTENV',
  hidden: 'SECRET_HIDDEN_DIR',
  template: 'SECRET_TEMPLATE',
};

let base: string;
let root: string;
let app: NestFastifyApplication;
let port: number;

function writeFixture(): void {
  const put = (abs: string, data: string) => {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, data);
  };
  put(join(root, 'index.html'), PUBLIC.index);
  put(join(root, 'index-template.html'), SECRETS.template);
  put(join(root, 'assets/app-abc123.js'), PUBLIC.asset);
  writeFileSync(join(root, 'assets/app-abc123.js.br'), brotliCompressSync(Buffer.from(`${PUBLIC.asset}`)));
  put(join(root, 'locales/en-US/translation.json'), PUBLIC.locale);
  put(join(root, '.env'), SECRETS.dotenv);
  put(join(root, '.hidden/x.txt'), SECRETS.hidden);
  put(join(base, 'secret.txt'), SECRETS.outside);
  put(join(base, 'dist-secret/x.txt'), SECRETS.sibling); // a sibling whose name starts with the root's
}

@Module({})
class StaticProbeModule implements OnModuleInit {
  constructor(private readonly adapterHost: HttpAdapterHost) {}
  async onModuleInit(): Promise<void> {
    const instance = this.adapterHost.httpAdapter.getInstance();
    await registerClientStatic(instance, root, join(root, 'index-template.html'));
    instance.get('*', (_req: unknown, reply: any) => reply.type('text/html').send(PUBLIC.fallback));
  }
}

function get(target: string, headers: string[] = []): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('error', reject);
    socket.on('end', () => {
      const data = Buffer.concat(chunks);
      const split = data.indexOf('\r\n\r\n');
      const head = data.subarray(0, split).toString('latin1');
      resolve({ status: Number(head.split(' ')[1]), body: data.subarray(split + 4) });
    });
    socket.write([`GET ${target} HTTP/1.1`, 'Host: wiki.example.com', ...headers, 'Connection: close', '', ''].join('\r\n'));
  });
}

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), 'ccc-967-static-'));
  root = join(base, 'dist');
  writeFixture();
  const moduleRef = await Test.createTestingModule({ imports: [StaticProbeModule] }).compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      trustProxy: true,
      routerOptions: { maxParamLength: 1000, ignoreTrailingSlash: true, ignoreDuplicateSlashes: true },
    }),
  );
  await app.init();
  await app.getHttpAdapter().getInstance().listen({ port: 0, host: '127.0.0.1' });
  port = (app.getHttpServer().address() as AddressInfo).port;
});

afterAll(async () => {
  await app?.close();
  rmSync(base, { recursive: true, force: true });
});

/** The body is one of the build's public files (or the fallback shell), byte for byte. */
const isPublic = (body: Buffer) => Object.values(PUBLIC).some((p) => body.equals(Buffer.from(p)));

describe('the fixture is live (anti-vacuity)', () => {
  it.each([
    ['/assets/app-abc123.js', PUBLIC.asset],
    ['/locales/en-US/translation.json', PUBLIC.locale],
    ['/index.html', PUBLIC.index],
    ['/some/deep/route', PUBLIC.fallback],
  ])('%s is served from the build', async (target, expected) => {
    const res = await get(target);
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe(expected);
  });
});

describe('GHSA-83w8: traversal and encoded variants reach only public files of the build, or a 4xx', () => {
  const VARIANTS = [
    '/../secret.txt',
    '/assets/../../secret.txt',
    '/assets/../index-template.html',
    '/assets/..%2f..%2fsecret.txt',
    '/assets/..%2F..%2Fsecret.txt',
    '/assets/%2e%2e/%2e%2e/secret.txt',
    '/assets/%2E%2E/%2E%2E/secret.txt',
    '/%2e%2e/secret.txt',
    '/%2e%2e%2fsecret.txt',
    '/..%2fsecret.txt',
    '/assets%2f..%2f..%2fsecret.txt',
    '/assets/%252e%252e/%252e%252e/secret.txt',
    '/assets/..%5c..%5csecret.txt',
    '/assets/..\\..\\secret.txt',
    '/../dist-secret/x.txt',
    '/assets/../../dist-secret/x.txt',
    '/foo/../assets/../../secret.txt',
    '/ASSETS/../../secret.txt',
    '/Assets/app-abc123.js',
    '/.env',
    '/%2eenv',
    '/%2Eenv',
    '/assets/../.env',
    '/.hidden/x.txt',
    '/%2ehidden/x.txt',
    '/index-template.html',
    '/INDEX-TEMPLATE.HTML',
    '/index%2dtemplate.html',
    '/assets/app-abc123.js.br',
    '/assets/app-abc123.js%2ebr',
    '/assets/app-abc123.js/..%2f..%2f..%2fsecret.txt',
    '//../secret.txt',
    '/./../secret.txt',
    '/assets/.%2e/.%2e/secret.txt',
    '/assets/%c0%ae%c0%ae/%c0%ae%c0%ae/secret.txt',
  ];

  it.each(VARIANTS)('GET %s', async (target) => {
    const res = await get(target, ['Accept-Encoding: identity']);
    const text = res.body.toString('latin1');
    for (const secret of Object.values(SECRETS)) expect(text).not.toContain(secret);
    if (res.status === 200) expect(isPublic(res.body)).toBe(true);
    else expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });

  it('a precompressed sibling is only ever negotiated for its own file, never served on its own name', async () => {
    const res = await get('/assets/app-abc123.js.br', ['Accept-Encoding: br']);
    expect(res.body.equals(brotliCompressSync(Buffer.from(PUBLIC.asset)))).toBe(false);
  });
});
