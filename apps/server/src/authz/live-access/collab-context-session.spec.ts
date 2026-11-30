// The revalidator only uses the two gateways as constructor TYPES, but Nest emits their runtime require for DI
// metadata, which would pull the collab and socket.io stacks in here. Stub them; this spec injects the real server.
jest.mock('../../collaboration/collaboration.gateway', () => ({
  CollaborationGateway: class {},
}));
jest.mock('../../ws/ws.gateway', () => ({ WsGateway: class {} }));

import { Hocuspocus } from '@hocuspocus/server';
import { authFrame, DOC_NAME, FakeSocket } from '../collab-ingress/collab-ingress.testkit';
import { LiveAccessRevalidator } from './live-access.revalidator';

/**
 * CCC authorization integration test (wiki-v2 #751, PR 972 review T1) — NOT upstream Docmost code.
 *
 * The live-access sweep re-checks each open collab connection's wiki session from `connection.context.sessionId`.
 * That field exists only because `AuthenticationExtension.onAuthenticate` RETURNS `{ user, sessionId }` and
 * Hocuspocus merges the hook's return value into the connection's context (seam §213; `collab-authenticate.spec.ts`
 * pins the return value, `collab-session-bound.pg.spec.ts` the real token's session). This spec pins the merge itself,
 * through a REAL Hocuspocus 4.7.1, and the sweep reading it: if a Hocuspocus bump stopped merging the return value,
 * every collab connection would carry no session and be closed on every sweep, and every other revalidator spec
 * (they build `context` by hand) would stay green.
 */
const USER = 'u-751';
const WS = 'ws-751';
const SESSION = 'sid-751';

const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('#751 the session onAuthenticate returns reaches the sweep through a real Hocuspocus', () => {
  const servers: Hocuspocus[] = [];
  const sockets: FakeSocket[] = [];
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.close(1000, 'test over');
    for (const hp of servers.splice(0)) hp.closeConnections();
    await settle();
  });

  async function connected() {
    const hp = new Hocuspocus({
      quiet: true,
      extensions: [
        {
          // what AuthenticationExtension.onAuthenticate returns (seam §213)
          async onAuthenticate() {
            return { user: { id: USER, workspaceId: WS }, sessionId: SESSION };
          },
        },
      ],
    } as never);
    servers.push(hp);
    const sock = new FakeSocket();
    sockets.push(sock);
    sock.connect(hp);
    sock.deliver(authFrame('token'));
    for (let i = 0; i < 200 && !hp.documents.get(DOC_NAME)?.getConnections().length; i++) await settle();
    const conn = hp.documents.get(DOC_NAME)!.getConnections()[0];
    return { hp, conn, sock };
  }

  function revalidator(hp: Hocuspocus, sessions: Array<{ id: string; userId: string; workspaceId: string }>) {
    const sessionRepo = { findActiveByUser: jest.fn(async () => sessions) };
    const svc = new LiveAccessRevalidator(
      { getResidentDocuments: () => hp.documents.values() } as never,
      { server: undefined } as never,
      { findById: async () => ({ id: USER, deactivatedAt: null, deletedAt: null }) } as never,
      { findManyByIds: async (ids: string[]) => ids.map((id) => ({ id, spaceId: 's1', deletedAt: null })) } as never,
      sessionRepo as never,
      { tryCheckBulk: async (_s: unknown, items: unknown[]) => items.map(() => true) } as never,
      'remote',
      {} as never,
    );
    return { svc, sessionRepo };
  }

  it("the hook's return value is the connection's context: user and sessionId", async () => {
    const { conn } = await connected();
    expect(conn.context).toMatchObject({ user: { id: USER, workspaceId: WS }, sessionId: SESSION });
  });

  it('the sweep reads that context: a live session keeps the writer, a revoked one closes it', async () => {
    const { hp, conn } = await connected();
    const close = jest.spyOn(conn, 'close');
    const live = revalidator(hp, [{ id: SESSION, userId: USER, workspaceId: WS }]);
    expect(await live.svc.request('sweep')).toMatchObject({ checked: 1, closed: 0, unknown: 0 });
    expect(live.sessionRepo.findActiveByUser).toHaveBeenCalledWith(USER, WS);
    expect(close).not.toHaveBeenCalled();

    const revoked = revalidator(hp, []); // signed out: no active row
    expect(await revoked.svc.request('sweep')).toMatchObject({ checked: 1, closed: 1, sessionEnded: 1 });
    expect(close).toHaveBeenCalled();
  });
});
