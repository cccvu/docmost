import { UnauthorizedException } from '@nestjs/common';
import { JwtStrategy } from '../../core/auth/strategies/jwt.strategy';
import { JwtPayload } from '../../core/auth/dto/jwt-payload';

/**
 * CCC authorization integration test — NOT upstream Docmost code (wiki-v2 #133, seam #160).
 *
 * The `/api/*` access-token verifier: every access token must name a live session of the same user and
 * workspace; a signed token without `sessionId` is refused, never let past the revocable-session check. Repos are
 * fakes.
 */
const SUB = '11111111-1111-4111-8111-111111111111';
const WS = '22222222-2222-4222-8222-222222222222';
const SID = '33333333-3333-4333-8333-333333333333';

const payload = (over: Partial<JwtPayload> = {}): JwtPayload => ({
  sub: SUB,
  email: 'x@shadow.wiki-v2.internal',
  workspaceId: WS,
  type: 'access',
  sessionId: SID,
  ...over,
});

const liveUser = {
  id: SUB,
  workspaceId: WS,
  deactivatedAt: null,
  deletedAt: null,
};
const workspace = { id: WS };
const liveSession = { id: SID, userId: SUB, workspaceId: WS };

const build = (
  session: Record<string, unknown> | undefined,
  https = false,
) => {
  const userRepo = { findById: jest.fn(async () => liveUser) } as any;
  const workspaceRepo = { findById: jest.fn(async () => workspace) } as any;
  const userSessionRepo = {
    findActiveById: jest.fn(async () => session),
  } as any;
  const sessionActivityService = { trackActivity: jest.fn() } as any;
  const environmentService = {
    getAppSecret: () => 'test-app-secret',
    isHttps: () => https,
    getCookieExpiresIn: () => new Date(0),
  } as any;
  const strategy = new JwtStrategy(
    userRepo,
    workspaceRepo,
    userSessionRepo,
    sessionActivityService,
    environmentService,
    {} as any,
  );
  return { strategy, userSessionRepo, sessionActivityService };
};

describe('JwtStrategy.validate: access tokens are session-bound (#133)', () => {
  it('rejects an access token without sessionId with 401, even when a live session row exists', async () => {
    const { strategy, userSessionRepo } = build(liveSession);
    const req = { raw: {} } as any;
    await expect(
      strategy.validate(req, payload({ sessionId: undefined })),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(userSessionRepo.findActiveById).not.toHaveBeenCalled();
    expect(req.raw.sessionId).toBeUndefined();
  });

  it('accepts an access token whose session is active and matches user + workspace', async () => {
    const { strategy, userSessionRepo, sessionActivityService } =
      build(liveSession);
    const req = { raw: {} } as any;
    await expect(strategy.validate(req, payload())).resolves.toEqual({
      user: liveUser,
      workspace,
    });
    expect(userSessionRepo.findActiveById).toHaveBeenCalledWith(SID);
    expect(req.raw.sessionId).toBe(SID);
    expect(sessionActivityService.trackActivity).toHaveBeenCalledWith(
      SID,
      SUB,
      WS,
    );
  });

  it('rejects a revoked, expired or unknown session (no active row) with 401', async () => {
    const { strategy } = build(undefined);
    await expect(
      strategy.validate({ raw: {} } as any, payload()),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  // wiki-v2 #755: a collab token carries the same session id (#537), so only its type keeps it off /api. The socket.io
  // upgrade gate refuses it by type before any read (realtime-socket-bounds.spec.ts, 'a wrong token type (collab)').
  it('rejects a collab-type token with 401 even when its session is live, before any session read', async () => {
    const { strategy, userSessionRepo, sessionActivityService } = build(liveSession);
    const req = { raw: {} } as any;
    await expect(
      strategy.validate(req, payload({ type: 'collab' } as unknown as Partial<JwtPayload>)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(userSessionRepo.findActiveById).not.toHaveBeenCalled();
    expect(sessionActivityService.trackActivity).not.toHaveBeenCalled();
    expect(req.raw.sessionId).toBeUndefined();
  });

  it.each([
    ['a different user', { ...liveSession, userId: 'someone-else' }],
    ['a different workspace', { ...liveSession, workspaceId: 'other-ws' }],
  ])('rejects a session that belongs to %s with 401', async (_n, session) => {
    const { strategy } = build(session);
    await expect(
      strategy.validate({ raw: {} } as any, payload()),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

// wiki-v2 #430: the extractor itself reads only the resolved cookie name (#310). passport-jwt keeps the
// configured `jwtFromRequest` as `_jwtFromRequest`; calling it is behavioural, so a fallback added on
// either side of the `||` goes red without pinning the source text.
describe('JwtStrategy jwtFromRequest: only the resolved cookie name, never the un-prefixed one (#430)', () => {
  const extract = (https: boolean, req: Record<string, unknown>) =>
    (build(liveSession, https).strategy as any)._jwtFromRequest(req);

  it('over https, an un-prefixed authToken cookie alone yields no token', () => {
    expect(
      extract(true, { cookies: { authToken: 'attacker' }, headers: {} }),
    ).toBeUndefined();
  });

  it('over https, __Host-authToken wins over a planted un-prefixed authToken', () => {
    expect(
      extract(true, {
        cookies: { '__Host-authToken': 'legit', authToken: 'attacker' },
        headers: {},
      }),
    ).toBe('legit');
  });

  it('with no cookie, the bearer header still answers (upstream behaviour)', () => {
    expect(
      extract(true, { cookies: {}, headers: { authorization: 'Bearer tok' } }),
    ).toBe('tok');
  });
});
