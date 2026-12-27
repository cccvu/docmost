import { AUDIT_CONTEXT_KEY } from '../../common/middlewares/audit-context.middleware';
import { SessionService } from '../../core/session/session.service';

/**
 * `user_sessions.ip_address` is `inet`, and the audit context's address is middleware-time `request.ip`: Fastify's
 * leftmost X-Forwarded-For token, unparsed. Only a value the column parses may reach the insert.
 */
describe('the session row’s IP address', () => {
  const storedIp = async (context: unknown) => {
    const insertSession = jest.fn(async (_row: any) => ({ id: 's1' }));
    const service = new SessionService(
      { generateAccessToken: async () => 'token' } as any,
      { insertSession } as any,
      { getCookieExpiresIn: () => new Date(0) } as any,
      { get: (key: unknown) => (key === AUDIT_CONTEXT_KEY ? context : undefined) } as any,
    );
    await expect(service.createSessionAndToken({ id: 'u1', workspaceId: 'w1' } as any)).resolves.toBe('token');
    expect(insertSession).toHaveBeenCalledTimes(1);
    return insertSession.mock.calls[0][0].ipAddress;
  };

  it.each(['not-an-ip<script>', '', 'junk', 'fe80::1%eth0'])('stores null for %p', async (ipAddress) => {
    expect(await storedIp({ ipAddress })).toBeNull();
  });

  it.each(['203.0.113.7', '2001:db8::1'])('stores the address %p as given', async (ipAddress) => {
    expect(await storedIp({ ipAddress })).toBe(ipAddress);
  });

  it('stores null with no audit context', async () => {
    expect(await storedIp(undefined)).toBeNull();
  });
});
