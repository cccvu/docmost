import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Logger } from '@nestjs/common';
import * as ts from 'typescript';
import { HttpAuthzClient } from './http-authz.client';
import { PlatformAuditClient } from './audit/platform-audit.client';
import { platformEdgeTrustFetch } from './collab-ingress/client-trust';

/**
 * CCC authorization test — NOT upstream Docmost code.
 *
 * Every outbound call that carries the shared service secret (`x-authz-service-secret`) refuses a redirect (#1307).
 * fetch's default `redirect: 'follow'` re-sends custom headers to the redirect target (undici strips only
 * Authorization and Cookie across origins), so a misconfigured PLATFORM_AUTHZ_URL or a redirecting proxy in front of
 * the platform would hand the secret to another host. Proven with the real fetch against two local servers: the
 * platform answers 302 to a second server, which must never be reached, and each caller fails closed as it does on
 * any transport error. A source pin keeps a new secret-bearing fetch from landing without the option.
 */
const SECRET = 'secret-bearing-fetch-spec-0123456789';
const HEADER = 'x-authz-service-secret';

const listen = (handler: (req: IncomingMessage, res: any) => void): Promise<{ server: Server; url: string }> =>
  new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });

describe('secret-bearing outbound fetches refuse redirects (#1307)', () => {
  let target: { server: Server; url: string };
  let platform: { server: Server; url: string };
  let reached: Array<string | string[] | undefined>;
  let platformHits: number;
  const env = { ...process.env };

  beforeAll(async () => {
    target = await listen((req, res) => {
      reached.push(req.headers[HEADER]);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"allowed":true,"results":[true],"status":"confirmed","trustedProxies":[],"xffTrusted":false}');
    });
    platform = await listen((req, res) => {
      platformHits++;
      req.resume();
      res.writeHead(302, { location: `${target.url}${req.url}` });
      res.end();
    });
  });

  beforeEach(() => {
    reached = [];
    platformHits = 0;
    process.env.PLATFORM_AUTHZ_URL = platform.url;
    process.env.PLATFORM_AUTHZ_SERVICE_SECRET = SECRET;
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...env };
  });

  afterAll(async () => {
    await new Promise((r) => platform.server.close(r));
    await new Promise((r) => target.server.close(r));
  });

  it('control: a plain fetch follows the redirect and re-sends the secret (the leak being closed)', async () => {
    const res = await fetch(`${platform.url}/authz/check`, { method: 'POST', headers: { [HEADER]: SECRET } });
    expect(res.status).toBe(200);
    expect(reached).toEqual([SECRET]);
  });

  it('HttpAuthzClient decisions: fail closed, the redirect target never reached', async () => {
    const client = new HttpAuthzClient();
    expect(await client.check({ provider: 'docmost', externalId: 'u1' }, 'view', 'space', 's1')).toBe(false);
    expect(
      await client.tryCheckBulk({ provider: 'docmost', externalId: 'u1' }, [
        { permission: 'view', resourceType: 'space', resourceId: 's1' },
      ]),
    ).toBeNull();
    expect(platformHits).toBe(2);
    expect(reached).toEqual([]);
  });

  it('HttpAuthzClient.settleProjection: pending (no verdict), the redirect target never reached', async () => {
    const out = await new HttpAuthzClient().settleProjection('1', 100);
    expect(out).toEqual({ status: 'pending', reason: 'settle-unreachable', from: 'none' });
    expect(platformHits).toBe(1);
    expect(reached).toEqual([]);
  });

  it('PlatformAuditClient.forward: dropped loudly, the redirect target never reached', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await new PlatformAuditClient().forward([{ event: 'page.restricted', resourceType: 'page' }]);
    expect(platformHits).toBe(1);
    expect(reached).toEqual([]);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/^AUDIT_FORWARD_FAILED transport/);
  });

  it('the edge-trust fetch: a transport failure, the redirect target never reached', async () => {
    const fetchTrust = platformEdgeTrustFetch('remote', process.env);
    expect(await fetchTrust!()).toEqual({ reason: 'transport' });
    expect(platformHits).toBe(1);
    expect(reached).toEqual([]);
  });

  it('source pin: the four fetches in files that name the secret (header or env variable) set redirect: error', () => {
    const root = join(__dirname, '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('.spec.ts') && !p.endsWith('.testkit.ts')) files.push(p);
      }
    };
    walk(root);
    const sites: string[] = [];
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      if (!src.includes(HEADER) && !src.includes('PLATFORM_AUTHZ_SERVICE_SECRET')) continue;
      const file = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && /^(globalThis\.)?fetch$/.test(n.expression.getText(file))) {
          const site = `${relative(root, f)}:${file.getLineAndCharacterOfPosition(n.getStart(file)).line + 1}`;
          sites.push(site);
          const init = n.arguments[1];
          const refuses =
            init !== undefined &&
            ts.isObjectLiteralExpression(init) &&
            init.properties.some(
              (p) =>
                ts.isPropertyAssignment(p) &&
                p.name.getText(file) === 'redirect' &&
                ts.isStringLiteral(p.initializer) &&
                p.initializer.text === 'error',
            );
          if (!refuses) offenders.push(site);
        }
        ts.forEachChild(n, visit);
      };
      visit(file);
    }
    expect(offenders).toEqual([]);
    // Exactly the four known call sites: a new one is looked at here (and gets a behaviour case above).
    expect(sites).toHaveLength(4);
  });
});
