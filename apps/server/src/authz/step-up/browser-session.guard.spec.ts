import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { BrowserSessionGuard } from './browser-session.guard';
import { STEP_UP_REQUIRED_CODE } from './remote-step-up.interceptor';

/**
 * BrowserSessionGuard (wiki-v2 #1180) — NOT upstream Docmost code. A route under it answers only a session whose OWN
 * `user_sessions` row records `mintKind: 'browser'`; a relay session, a kindless one and every unreadable case are
 * `403 {code: 'step_up_required'}`.
 */
const USER_ID = '0198c2a1-0000-7000-8000-000000000001';
const OTHER_USER_ID = '0198c2a1-0000-7000-8000-000000000002';
const WORKSPACE_ID = '0198c2a1-0000-7000-8000-0000000000aa';
const OTHER_WORKSPACE_ID = '0198c2a1-0000-7000-8000-0000000000bb';
const now = Math.floor(Date.now() / 1000);
const fresh = { authTime: now - 60, freshUntil: now + 7140 };

interface Row {
  id: string;
  userId: string;
  workspaceId: string;
  metadata: unknown;
  revokedAt?: Date | null;
}

const row = (id: string, metadata: unknown, over: Partial<Row> = {}): Row => ({
  id,
  userId: USER_ID,
  workspaceId: WORKSPACE_ID,
  metadata,
  ...over,
});

function setup(rows: Row[]) {
  const repo = {
    findActiveById: jest.fn(async (id: string) => rows.find((r) => r.id === id && !r.revokedAt)),
  };
  const guard = new BrowserSessionGuard(repo as any);
  const run = (sessionId: unknown, user: unknown = { user: { id: USER_ID }, workspace: { id: WORKSPACE_ID } }) =>
    guard.canActivate({
      switchToHttp: () => ({ getRequest: () => ({ user, raw: { sessionId } }) }),
    } as unknown as ExecutionContext);
  return { run, repo };
}

async function expectStepUp(p: Promise<unknown>): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ForbiddenException);
  expect((err as ForbiddenException).getStatus()).toBe(403);
  expect((err as ForbiddenException).getResponse()).toMatchObject({ code: STEP_UP_REQUIRED_CODE });
}

describe('BrowserSessionGuard — only a browser-minted session passes (#1180)', () => {
  it('a browser session passes, with or without freshness, from an object or a JSON-string metadata', async () => {
    const { run } = setup([
      row('s-browser', { mintKind: 'browser', ...fresh }),
      row('s-browser-stale', { mintKind: 'browser' }),
      row('s-browser-json', JSON.stringify({ mintKind: 'browser' })),
    ]);
    await expect(run('s-browser')).resolves.toBe(true);
    await expect(run('s-browser-stale')).resolves.toBe(true);
    await expect(run('s-browser-json')).resolves.toBe(true);
  });

  it('a relay session is refused, fresh or not (an agent never passes)', async () => {
    const { run } = setup([row('s-relay', { mintKind: 'relay', ...fresh }), row('s-relay-bare', { mintKind: 'relay' })]);
    await expectStepUp(run('s-relay'));
    await expectStepUp(run('s-relay-bare'));
  });

  it.each<[string, unknown]>([
    ['no metadata (a native or pre-#1180 session)', null],
    ['freshness but no kind (minted before the kind existed)', fresh],
    ['an unknown kind', { mintKind: 'native', ...fresh }],
    ['a case variant', { mintKind: 'Browser' }],
    ['garbled metadata', '{mintKind'],
  ])('kindless or garbled: %s ⇒ refused', async (_label, metadata) => {
    const { run } = setup([row('s1', metadata)]);
    await expectStepUp(run('s1'));
  });

  it("refuses a missing session id, a missing or revoked row, and another user's or workspace's browser row", async () => {
    const { run } = setup([
      row('s-revoked', { mintKind: 'browser' }, { revokedAt: new Date() }),
      row('s-other-user', { mintKind: 'browser' }, { userId: OTHER_USER_ID }),
      row('s-other-ws', { mintKind: 'browser' }, { workspaceId: OTHER_WORKSPACE_ID }),
    ]);
    await expectStepUp(run(undefined));
    await expectStepUp(run(''));
    await expectStepUp(run(42));
    await expectStepUp(run('s-missing'));
    await expectStepUp(run('s-revoked'));
    await expectStepUp(run('s-other-user'));
    await expectStepUp(run('s-other-ws'));
  });

  it('refuses a request with no authenticated user or workspace, without reading a row', async () => {
    const { run, repo } = setup([row('s-browser', { mintKind: 'browser' })]);
    await expectStepUp(run('s-browser', null));
    await expectStepUp(run('s-browser', { user: { id: USER_ID } }));
    await expectStepUp(run('s-browser', { workspace: { id: WORKSPACE_ID } }));
    expect(repo.findActiveById).not.toHaveBeenCalled();
  });

  it('reads exactly the request’s own row', async () => {
    const { run, repo } = setup([row('s-browser', { mintKind: 'browser' })]);
    await run('s-browser');
    expect(repo.findActiveById).toHaveBeenCalledTimes(1);
    expect(repo.findActiveById).toHaveBeenCalledWith('s-browser');
  });
});
