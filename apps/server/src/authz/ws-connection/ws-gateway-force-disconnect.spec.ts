import { WsGateway } from '../../ws/ws.gateway';
import { getUserRoomName } from '../../ws/ws.utils';

/**
 * CCC authorization integration test (#455). Lives in authz/ (CCC-owned) though it exercises the upstream
 * WsGateway seam, mirroring how ws-connection-live.spec.ts / collab-disconnect.controller.spec.ts test the
 * notifications-plane revocation from here.
 *
 * `forceDisconnectUser` must drop a user's LIVE notifications/tree sockets by disconnecting their per-user
 * room (`getUserRoomName`) and CLOSING the underlying connections (`disconnectSockets(true)`). The
 * connect-time `isWsConnectionLive` gate only refuses NEW sockets, so this is what actually cuts an
 * already-open, ping-kept-alive metadata feed on account disable.
 *
 * Only `server` is exercised here; the other constructor deps are irrelevant to this method, so they are
 * left undefined (constructing the gateway just assigns fields — no lifecycle runs).
 */
const newGateway = () =>
  new WsGateway(
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
  );

describe('WsGateway.forceDisconnectUser (#455 notifications force-close)', () => {
  it('disconnects the user room and closes the underlying sockets', () => {
    const disconnectSockets = jest.fn();
    const inRoom = jest.fn(() => ({ disconnectSockets }));
    const gateway = newGateway();
    (gateway as any).server = { in: inRoom };

    gateway.forceDisconnectUser('user-123');

    expect(inRoom).toHaveBeenCalledWith(getUserRoomName('user-123'));
    // `true` = actually CLOSE the low-level connection, not just leave rooms (so it cannot keep streaming).
    expect(disconnectSockets).toHaveBeenCalledWith(true);
  });

  it('is a safe no-op before the server is initialised (afterInit not yet run)', () => {
    const gateway = newGateway();
    (gateway as any).server = undefined;
    expect(() => gateway.forceDisconnectUser('user-123')).not.toThrow();
  });
});

/**
 * wiki-v2 #751 (seam §161): `handleConnection` stores the access token's `sessionId` on `socket.data`, beside
 * `userId`/`workspaceId`, so the LiveAccessRevalidator sweep can re-check the session on the OPEN socket. Without it
 * the sweep's session fact would read "no session" and disconnect every socket, or (with the fact removed) a
 * signed-out session's socket would stay open; this pins the wiring.
 */
describe('WsGateway.handleConnection stores the session for the revalidator (wiki-v2 #751)', () => {
  const SUB = 'user-751';
  const WS = 'ws-751';
  const SID = 'sid-751';
  const gatewayWith = (session: unknown, user: unknown = { id: SUB, deactivatedAt: null, deletedAt: null }) =>
    new WsGateway(
      { verifyJwt: async () => ({ sub: SUB, workspaceId: WS, sessionId: SID, type: 'access' }) } as any,
      { getUserSpaceIds: async () => ['s1'] } as any,
      undefined as any,
      undefined as any,
      { isHttps: () => false } as any,
      { findById: async () => user } as any,
      { findActiveById: async () => session } as any,
    );
  const client = () => ({
    handshake: { headers: { cookie: 'authToken=t' } },
    data: {} as Record<string, unknown>,
    join: jest.fn(),
    emit: jest.fn(),
    disconnect: jest.fn(),
  });

  it("a live connect carries the token's sessionId on socket.data", async () => {
    const c = client();
    await gatewayWith({ id: SID, userId: SUB, workspaceId: WS }).handleConnection(c as any);
    expect(c.data).toEqual({ userId: SUB, workspaceId: WS, sessionId: SID });
    expect(c.join).toHaveBeenCalledWith([`user-${SUB}`, `workspace-${WS}`, 'space-s1']);
    expect(c.disconnect).not.toHaveBeenCalled();
  });

  it('control: a connect whose session is not live sets nothing and is disconnected', async () => {
    const c = client();
    await gatewayWith(undefined).handleConnection(c as any);
    expect(c.data).toEqual({});
    expect(c.disconnect).toHaveBeenCalled();
  });

  it('a deactivated user is disconnected even though the session is still live', async () => {
    const c = client();
    const live = { id: SID, userId: SUB, workspaceId: WS };
    await gatewayWith(live, { id: SUB, deactivatedAt: new Date(), deletedAt: null }).handleConnection(c as any);
    expect(c.data).toEqual({});
    expect(c.join).not.toHaveBeenCalled();
    expect(c.disconnect).toHaveBeenCalled();
  });
});
