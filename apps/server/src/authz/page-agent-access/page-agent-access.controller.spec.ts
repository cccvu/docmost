import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RemoteOnlyGuard } from '../mode/remote-only.guard';
import { BrowserSessionGuard } from '../step-up/browser-session.guard';
import { AUTHZ_PROPAGATION_HEADER } from '../live-access/authz-propagation-header';
import { NARROWING_ROUTES } from '../live-access/narrowing-routes';
import { REMOTE_STEP_UP_ROUTES } from '../step-up/remote-step-up.table';
import { PageAgentAccessController, PageAgentVetoController } from './page-agent-access.controller';

/**
 * #1180: the agent access routes as wired — paths, guards (native 404 first, then the session, then browser-only on
 * the four writes), the frozen response bodies, and each write's settle class: disable and veto set are narrowing
 * routes [I109], enable and veto clear are stepped up (`agentAccess`) and pass the widening settle's verdict on.
 */
describe('PageAgentAccessController / PageAgentVetoController (#1180)', () => {
  const routes: Array<[Function, string, string, boolean]> = [
    [PageAgentAccessController, 'enable', 'enable', true],
    [PageAgentAccessController, 'disable', 'disable', true],
    [PageAgentAccessController, 'info', 'info', false],
    [PageAgentAccessController, 'list', 'list', false],
    [PageAgentVetoController, 'set', 'set', true],
    [PageAgentVetoController, 'clear', 'clear', true],
  ];

  it('mounts under pages/agent-access and pages/agent-veto, RemoteOnlyGuard before JwtAuthGuard', () => {
    expect(Reflect.getMetadata(PATH_METADATA, PageAgentAccessController)).toBe('pages/agent-access');
    expect(Reflect.getMetadata(PATH_METADATA, PageAgentVetoController)).toBe('pages/agent-veto');
    for (const c of [PageAgentAccessController, PageAgentVetoController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, c)).toEqual([RemoteOnlyGuard, JwtAuthGuard]);
    }
  });

  it.each(routes)('%p.%s: POST %s, 200, browser-only exactly when it writes', (c, handler, path, write) => {
    const fn = (c as { prototype: Record<string, Function> }).prototype[handler];
    expect(Reflect.getMetadata(PATH_METADATA, fn)).toBe(path);
    expect(Reflect.getMetadata(METHOD_METADATA, fn)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, fn)).toBe(200);
    expect(Reflect.getMetadata(GUARDS_METADATA, fn) ?? []).toEqual(write ? [BrowserSessionGuard] : []);
  });

  it('settle and step-up classes: disable + veto set narrow; enable + veto clear are stepped up; reads neither', () => {
    const key = (c: Function, h: string) => `${c.name}.${h}`;
    const narrowing = routes.filter(([c, h]) => NARROWING_ROUTES.has(key(c, h))).map(([c, h]) => key(c, h));
    const stepped = routes.filter(([c, h]) => REMOTE_STEP_UP_ROUTES.has(key(c, h))).map(([c, h]) => key(c, h));
    expect(narrowing).toEqual(['PageAgentAccessController.disable', 'PageAgentVetoController.set']);
    expect(stepped).toEqual(['PageAgentAccessController.enable', 'PageAgentVetoController.clear']);
    for (const k of stepped) expect(REMOTE_STEP_UP_ROUTES.get(k)?.kind).toBe('agentAccess');
  });

  const user = { id: 'u1', workspaceId: 'w1' } as never;
  const reply = () => {
    const headers: Record<string, string> = {};
    return { sent: false, headers, header: (k: string, v: string) => void (headers[k] = v) };
  };

  it('answers the frozen bodies and passes the widening verdict as Authz-Propagation', async () => {
    const svc = {
      enableAgentAccess: jest.fn(async () => 'confirmed' as const),
      disableAgentAccess: jest.fn(async () => undefined),
      setAgentVeto: jest.fn(async () => undefined),
      clearAgentVeto: jest.fn(async () => undefined),
      info: jest.fn(async () => ({ applicable: true, optedIn: false, vetoed: false, canManageVeto: false })),
      listOptIns: jest.fn(async () => ({ items: [], meta: {} })),
    };
    const access = new PageAgentAccessController(svc as never);
    const veto = new PageAgentVetoController(svc as never);
    const r1 = reply();
    expect(await access.enable({ pageId: 'p' }, user, r1 as never)).toStrictEqual({ optedIn: true });
    expect(r1.headers).toEqual({ [AUTHZ_PROPAGATION_HEADER]: 'confirmed' });
    expect(await access.disable({ pageId: 'p' }, user)).toStrictEqual({ optedIn: false });
    expect(await veto.set({ pageId: 'p' }, user)).toStrictEqual({ vetoed: true });
    const r2 = reply();
    expect(await veto.clear({ pageId: 'p' }, user, r2 as never)).toStrictEqual({ vetoed: false });
    expect(r2.headers).toEqual({}); // a no-op asked nothing: no header (unknown)
    expect(svc.enableAgentAccess).toHaveBeenCalledWith('p', user);
    expect(svc.disableAgentAccess).toHaveBeenCalledWith('p', user);
  });
});
