import { Test } from '@nestjs/testing';
import fastify, { type FastifyInstance } from 'fastify';
import fastifyIp from 'fastify-ip';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { EdgeTrust } from '../collab-ingress/client-address';
import { installTrustedRequestIp, trustedRequestIp, TrustedRequestIpInstaller, UNKNOWN_CLIENT_IP } from './trusted-request-ip';

/**
 * The trusted `request.ip` hook on bare Fastify (main.ts's `trustProxy: true`), in every order it could be registered
 * relative to `fastify-ip`, plus main.ts's own `raw.ip` copy. The Nest wiring and the real readers are
 * advisory-evidence/trust-proxy.http.spec.ts.
 */
const PEER = '172.31.20.10';
const PROXY = '192.0.2.200';
const CLIENT = '198.51.100.7';
const FORGED = { 'x-client-ip': '6.6.6.1', 'x-real-ip': '6.6.6.2', 'cf-connecting-ip': '6.6.6.3', 'true-client-ip': '6.6.6.4' };
const ACTIVE: EdgeTrust = { trustedProxies: [PROXY], xffTrusted: true };

type Order = 'after-fastify-ip' | 'before-fastify-ip' | 'without-fastify-ip' | 'control: no hook';

/** main.ts's copy of `request.ip` onto the raw request. */
const mainCopy = (request: any, _reply: unknown, done: () => void) => {
  request.raw.ip = request.ip;
  done();
};

async function build(order: Order, trust: () => EdgeTrust | null): Promise<FastifyInstance> {
  const app = fastify({ trustProxy: true });
  if (order === 'before-fastify-ip') installTrustedRequestIp(app, trust);
  if (order !== 'without-fastify-ip') {
    await app.register(fastifyIp);
    app.addHook('onRequest', mainCopy);
  }
  if (order === 'after-fastify-ip' || order === 'without-fastify-ip') installTrustedRequestIp(app, trust);
  app.get('/probe', async (req: any) => ({ ip: req.ip, rawIp: req.raw.ip }));
  await app.ready();
  return app;
}

/** The onRequest hook names in registration order (anti-vacuity: each case really has the order it names). */
function hookNames(app: FastifyInstance): string[] {
  const inst = app as unknown as Record<symbol, { onRequest?: Array<{ name?: string }> }>;
  const key = Object.getOwnPropertySymbols(inst).find((s) => String(s).toLowerCase().includes('hooks'));
  expect(key).toBeDefined(); // a private Fastify symbol: an upgrade that renames it fails here
  return (inst[key!].onRequest ?? []).map((f) => f.name || '(anonymous)');
}

const probe = async (app: FastifyInstance, headers: Record<string, string>) =>
  (await app.inject({ method: 'GET', url: '/probe', remoteAddress: PEER, headers })).json() as { ip: string; rawIp: string };

describe('the trusted request.ip hook, whatever its order relative to fastify-ip', () => {
  const orders: Array<[Order, string[]]> = [
    ['after-fastify-ip', ['redefineIpDecorator', 'mainCopy', 'trustedRequestIpHook']],
    ['before-fastify-ip', ['trustedRequestIpHook', 'redefineIpDecorator', 'mainCopy']],
    ['without-fastify-ip', ['trustedRequestIpHook']],
  ];

  it.each(orders)('%s: the hooks run in that order', async (order, names) => {
    const app = await build(order, () => null);
    try {
      expect(hookNames(app)).toEqual(names);
    } finally {
      await app.close();
    }
  });

  it.each(orders)('%s: trust unknown → the socket peer, every forged header ignored', async (order) => {
    const app = await build(order, () => null);
    try {
      expect(await probe(app, {})).toEqual({ ip: PEER, rawIp: PEER });
      expect(await probe(app, FORGED)).toEqual({ ip: PEER, rawIp: PEER });
      expect(await probe(app, { 'x-forwarded-for': CLIENT })).toEqual({ ip: PEER, rawIp: PEER });
    } finally {
      await app.close();
    }
  });

  it.each(orders)('%s: trust active → the walk, read per request', async (order) => {
    let trust: EdgeTrust | null = null;
    const app = await build(order, () => trust);
    try {
      const headers = { ...FORGED, 'x-forwarded-for': `6.6.6.5, ${CLIENT}, ${PROXY}` };
      expect(await probe(app, headers)).toEqual({ ip: PEER, rawIp: PEER });
      trust = ACTIVE;
      expect(await probe(app, headers)).toEqual({ ip: CLIENT, rawIp: CLIENT });
    } finally {
      await app.close();
    }
  });

  it('control: with no hook, fastify-ip hands handlers the client-chosen X-Client-IP', async () => {
    const app = await build('control: no hook', () => ACTIVE);
    try {
      expect(hookNames(app)).toEqual(['redefineIpDecorator', 'mainCopy']);
      expect(await probe(app, FORGED)).toEqual({ ip: '6.6.6.1', rawIp: '6.6.6.1' });
    } finally {
      await app.close();
    }
  });
});

describe('no socket peer', () => {
  it('is UNKNOWN_CLIENT_IP, never empty (an empty fastify-ip cache re-reads the headers)', () => {
    expect(trustedRequestIp({ headers: { 'x-client-ip': '6.6.6.1' } }, null)).toBe(UNKNOWN_CLIENT_IP);
    expect(trustedRequestIp({ headers: {}, socket: { remoteAddress: '' } }, ACTIVE)).toBe(UNKNOWN_CLIENT_IP);
    let hook: ((req: any, reply: unknown, done: () => void) => void) | undefined;
    installTrustedRequestIp({ addHook: (_name, fn) => (hook = fn) }, () => null);
    const req: any = { raw: { headers: { 'x-client-ip': '6.6.6.1' } } };
    hook!(req, {}, () => undefined);
    expect([req.ip, req._fastifyip, req.raw.ip]).toEqual([UNKNOWN_CLIENT_IP, UNKNOWN_CLIENT_IP, UNKNOWN_CLIENT_IP]);
  });
});

describe('TrustedRequestIpInstaller', () => {
  const trust = { trust: null };
  const installer = (instance: unknown) => new TrustedRequestIpInstaller({ httpAdapter: { getInstance: () => instance } } as never, trust as never);

  it('installs nothing without a Fastify instance', () => {
    expect(() => installer(undefined).onModuleInit()).not.toThrow();
    expect(() => installer({}).onModuleInit()).not.toThrow();
  });

  it('fails the boot when addHook refuses', () => {
    const refusing = {
      addHook: () => {
        throw Object.assign(new Error('already listening'), { code: 'FST_ERR_INSTANCE_ALREADY_LISTENING' });
      },
    };
    expect(() => installer(refusing).onModuleInit()).toThrow('already listening');
  });

  it('a graph without CollabClientTrust refuses to build', async () => {
    await expect(Test.createTestingModule({ providers: [TrustedRequestIpInstaller] }).compile()).rejects.toThrow(/CollabClientTrust/);
  });
});

describe('fastify-ip’s cache is written only here', () => {
  const SRC = join(__dirname, '..', '..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      if (name === 'node_modules' || name === 'ee') return [];
      if (statSync(p).isDirectory()) return files(p);
      return /\.ts$/.test(name) && !/\.spec\.ts$/.test(name) ? [p] : [];
    });

  it('no source outside authz/trusted-ip/ names _fastifyip', () => {
    const hits = files(SRC).filter((f) => readFileSync(f, 'utf8').includes('_fastifyip'));
    expect(hits.map((f) => relative(SRC, f))).toEqual(['authz/trusted-ip/trusted-request-ip.ts']);
  });
});
