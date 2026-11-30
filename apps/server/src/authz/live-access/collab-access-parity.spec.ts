import { NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';

// collaboration.util pulls in tiptap/@docmost/editor-ext/yjs, which jest cannot load; the extension only needs
// getPageId from it.
jest.mock('../../collaboration/collaboration.util', () => ({
  getPageId: (name: string) => name.split('.')[1],
}));

import { AuthenticationExtension } from '../../collaboration/extensions/authentication.extension';
import { COLLAB_INVALID_TOKEN_REASON } from '../collab-ingress/auth-refusal';
import { CollabSocketBounds } from '../collab-ingress/socket-bounds';
import { PdpSpaceMemberRepo } from '../pdp-space-member.repo';
import { PdpPagePermissionRepo } from '../pdp-page-permission.repo';
import { spyKysely } from '../../service-bridge/kysely-spy.testkit';
import { CollabAccess, decideCollabAccess, decideOpenCollabAccess } from './collab-access.decision';

/**
 * CCC authorization fitness test (#501).
 *
 * `decideCollabAccess` (the live-connection revalidator's decision) deliberately RE-IMPLEMENTS the upstream
 * connect-time decision in `AuthenticationExtension.onAuthenticate`. If the two ever disagree, the revalidator
 * either leaves open a connection the connect path would refuse (fail OPEN), or closes one the connect path
 * lets straight back in (a close → reconnect → close loop). This drives the SAME facts through BOTH — the real
 * extension over the real PDP-backed repos, and the pure decision — and asserts they agree.
 *
 * The deliberate differences are failures, where connect fails closed (deny) and revalidation answers `unknown` (no
 * action; the revalidator caps consecutive unknowns). Each mapping is asserted explicitly below:
 *   1. a PDP failure;
 *   2. a failed #524 lineage read;
 *   3. wiki-v2 #751: a failed session read: deny at connect, unknown at revalidate (and only where every other fact
 *      allows: a definite deny from another fact is a deny on both paths).
 *
 * wiki-v2 #751: the session is a fact on BOTH paths. Every matrix case also runs with its session revoked (deny on
 * both) and with its session read failing (the third difference above).
 *
 * #524: each case also fixes the page's lineage in the fork's own rows (`open` = a root with no restriction,
 * `restricted` = a restriction on it). The connect path reads it through the real repo; the decision is handed
 * what the revalidator would read (`lineageRestricted`).
 */

const USER = '11111111-1111-4111-8111-111111111111';
const WS = '22222222-2222-4222-8222-222222222222';
const PAGE = '33333333-3333-4333-8333-333333333333';
const SPACE = '44444444-4444-4444-8444-444444444444';
const SID = '55555555-5555-4555-8555-555555555555';

type Grants = Partial<
  Record<
    'administer' | 'edit' | 'view' | 'pageView' | 'pageEdit' | 'locked',
    boolean
  >
>;

interface Case {
  name: string;
  user?: Record<string, unknown> | null;
  page?: Record<string, unknown> | null;
  grants: Grants;
  pdpFails?: boolean;
  lineage?: 'open' | 'restricted' | 'error';
  /** #537: the token's session row is gone (signed out / revoked); absent = live. */
  sessionRevoked?: boolean;
  /** wiki-v2 #751: the session row read fails (the fork DB is down). */
  sessionReadFails?: boolean;
}

const SESSION_DOWN = new Error('session read failed');

/** #537: the connect re-reads the collab token's session row. Live unless the case revokes it or its read fails. */
function sessionsFor(c: Case) {
  return {
    findActiveById: async (id: string) => {
      if (c.sessionReadFails) throw SESSION_DOWN;
      return c.sessionRevoked ? undefined : { id, userId: USER, workspaceId: WS };
    },
  } as any;
}

/** The fork DB for the repo's #524 lineage walk: a one-row walk that ends at a root. */
function dbFor(c: Case) {
  return spyKysely((q) => {
    if (c.lineage === 'error') throw new Error('db down');
    return [
      {
        id: q.parameters[0],
        parent_page_id: null,
        depth: 0,
        restricted: c.lineage === 'restricted',
      },
    ];
  }).db;
}

/** A PDP stub for the repos: answers space administer/edit/view and page view/edit/locked from `grants`. */
function authzFor(c: Case) {
  const answer = (items: { permission: string; resourceType: string }[]) =>
    items.map((i) => {
      const g = c.grants;
      if (i.resourceType === 'space')
        return !!g[i.permission as 'administer' | 'edit' | 'view'];
      if (i.permission === 'view') return !!g.pageView;
      if (i.permission === 'edit') return !!g.pageEdit;
      return !!g.locked;
    });
  return {
    checkBulk: async (
      _s: unknown,
      items: { permission: string; resourceType: string }[],
    ) => (c.pdpFails ? items.map(() => false) : answer(items)), // the real client's fail-closed all-false (no repo uses it since #696)
    tryCheckBulk: async (
      _s: unknown,
      items: { permission: string; resourceType: string }[],
    ) => (c.pdpFails ? null : answer(items)),
  };
}

/**
 * #790/#810: the extension's socket bounds with the auth rates switched off: their burst (64) would refuse this matrix's
 * later cases for its one user and session. This spec is about the access decision; collab-ingress/auth-rate.spec.ts
 * pins the rates on the same extension.
 */
function unrated(): CollabSocketBounds {
  const bounds = new CollabSocketBounds();
  jest.spyOn(bounds, 'chargeSession').mockImplementation(() => undefined);
  jest.spyOn(bounds, 'chargeUser').mockImplementation(() => undefined);
  return bounds;
}

const liveUser = {
  id: USER,
  workspaceId: WS,
  deactivatedAt: null,
  deletedAt: null,
};
const livePage = { id: PAGE, spaceId: SPACE, deletedAt: null };

async function connectDecision(c: Case): Promise<CollabAccess> {
  const authz = authzFor(c) as any;
  const ext = new AuthenticationExtension(
    { verifyJwt: async () => ({ sub: USER, workspaceId: WS, sessionId: SID }) } as any,
    { findById: async () => (c.user === undefined ? liveUser : c.user) } as any,
    { findById: async () => (c.page === undefined ? livePage : c.page) } as any,
    new PdpSpaceMemberRepo({} as any, {} as any, {} as any, {} as any, authz),
    new PdpPagePermissionRepo(dbFor(c), {} as any, {} as any, authz),
    sessionsFor(c),
    unrated(),
  );
  const data = {
    documentName: `page.${PAGE}`,
    token: 't',
    connectionConfig: { readOnly: false },
  } as any;
  try {
    await ext.onAuthenticate(data);
  } catch (e) {
    // Hocuspocus refuses the connection on ANY throw from onAuthenticate. #696: a PDP that could not answer is a
    // 503 (retryable), which refuses the connect exactly as a deny does.
    if (
      e instanceof UnauthorizedException ||
      e instanceof NotFoundException ||
      e instanceof ServiceUnavailableException
    )
      return 'deny';
    // #755: a session no longer live is refused with the quiet `{ reason }` refusal (logged `session_not_live`)
    if (JSON.stringify(e) === JSON.stringify({ reason: COLLAB_INVALID_TOKEN_REASON })) return 'deny';
    // wiki-v2 #751: a failed session read throws out of isWsConnectionLive, which refuses the connection.
    if (e === SESSION_DOWN) return 'deny';
    throw e;
  }
  return data.connectionConfig.readOnly ? 'read' : 'write';
}

function revalidateDecision(c: Case): CollabAccess {
  const g = c.grants;
  return decideCollabAccess({
    user: c.user === undefined ? liveUser : c.user,
    page: c.page === undefined ? livePage : c.page,
    space: c.pdpFails
      ? null
      : { administer: !!g.administer, edit: !!g.edit, view: !!g.view },
    pagePerms: c.pdpFails
      ? null
      : { view: !!g.pageView, edit: !!g.pageEdit, locked: !!g.locked },
    lineageRestricted:
      c.lineage === 'error' ? null : c.lineage === 'restricted',
    // wiki-v2 #751: what the revalidator's SessionCache answers (`'error'` → null).
    sessionLive: c.sessionReadFails ? null : !c.sessionRevoked,
  });
}

const cases: Case[] = [];
const roles: Array<[string, Grants]> = [
  ['admin', { administer: true, edit: true, view: true }],
  ['writer', { edit: true, view: true }],
  ['reader', { view: true }],
  ['no role', {}],
  // #542: bindings without space view (or without edit) must get exactly what the PDP gives — no native role
  // without view, and reader (never admin) for administer + view without edit.
  ['administer only (manage_members, no view)', { administer: true }],
  ['administer + view, no edit', { administer: true, view: true }],
  ['edit only (no view)', { edit: true }],
  ['administer + edit, no view', { administer: true, edit: true }],
];
for (const [role, space] of roles) {
  for (const locked of [false, true]) {
    for (const pageView of [false, true]) {
      for (const pageEdit of [false, true]) {
        // Edit implies view in the schema since #542: `role_binding.can_edit` requires `grants_view` too, so no
        // binding (space or page scope) yields page#edit without page#view.
        if (pageEdit && !pageView) continue;
        for (const lineage of ['open', 'restricted'] as const) {
          cases.push({
            name: `${role}, locked=${locked}, pageView=${pageView}, pageEdit=${pageEdit}, lineage=${lineage}`,
            grants: { ...space, locked, pageView, pageEdit },
            lineage,
          });
        }
      }
    }
  }
}
cases.push(
  // #542: named negatives on an unrestricted, placed page (also covered by the matrix above).
  {
    name: '#542 administer without view on an unrestricted page → deny',
    grants: { administer: true, pageView: false, pageEdit: false },
    lineage: 'open',
  },
  {
    name: '#542 administer + view without edit on an unrestricted page → read-only',
    grants: { administer: true, view: true, pageView: true },
    lineage: 'open',
  },
  {
    name: 'writer on a TRASHED page',
    page: { ...livePage, deletedAt: new Date() },
    grants: { edit: true, view: true, pageView: true, pageEdit: true },
  },
  // #524: "no view, not locked" — a page the PDP has not placed. Since ADR 0027 Release B (#493) trashing KEEPS the
  // #space/#parent edges, so in production this is a new or re-parented page not projected yet (or a subject without
  // space view); the trashed variant stays as the defensive case.
  {
    name: 'writer on a TRASHED page the PDP no longer places, restricted lineage',
    page: { ...livePage, deletedAt: new Date() },
    grants: { edit: true, view: true },
    lineage: 'restricted',
  },
  {
    name: 'writer on a TRASHED page the PDP no longer places, open lineage',
    page: { ...livePage, deletedAt: new Date() },
    grants: { edit: true, view: true },
    lineage: 'open',
  },
  {
    name: 'missing user',
    user: null,
    grants: { edit: true, view: true, pageView: true, pageEdit: true },
  },
  {
    name: 'DEACTIVATED user',
    user: { ...liveUser, deactivatedAt: new Date() },
    grants: { edit: true, view: true, pageView: true, pageEdit: true },
  },
  {
    name: 'DELETED user',
    user: { ...liveUser, deletedAt: new Date() },
    grants: { edit: true, view: true, pageView: true, pageEdit: true },
  },
  {
    name: 'missing page',
    page: null,
    grants: { edit: true, view: true, pageView: true, pageEdit: true },
  },
);

// wiki-v2 #751: the whole matrix again with the session revoked (agree: deny on both), and with its read failing.
const revokedCases: Case[] = cases.map((c) => ({
  ...c,
  name: `${c.name}, session revoked`,
  sessionRevoked: true,
}));
const sessionReadFailsCases: Case[] = cases.map((c) => ({
  ...c,
  name: `${c.name}, session read fails`,
  sessionReadFails: true,
}));

describe('collab access parity: decideCollabAccess ⇔ AuthenticationExtension.onAuthenticate (#501)', () => {
  it.each(cases)('agrees on: $name', async (c) => {
    expect(revalidateDecision(c)).toBe(await connectDecision(c));
  });

  it.each(revokedCases)('wiki-v2 #751 agrees on: $name (deny on both)', async (c) => {
    expect(await connectDecision(c)).toBe('deny');
    expect(revalidateDecision(c)).toBe('deny');
  });

  it.each(sessionReadFailsCases)(
    'wiki-v2 #751 the third difference on: $name (deny at connect; at revalidate deny where another fact denies, else unknown)',
    async (c) => {
      expect(await connectDecision(c)).toBe('deny');
      const otherwise = revalidateDecision({ ...c, sessionReadFails: false });
      expect(revalidateDecision(c)).toBe(otherwise === 'deny' ? 'deny' : 'unknown');
    },
  );

  it.each([
    ['administer only (no view)', { administer: true }, 'deny'],
    ['administer + edit (no view)', { administer: true, edit: true }, 'deny'],
    ['edit only (no view)', { edit: true }, 'deny'],
    ['administer + view (no edit)', { administer: true, view: true, pageView: true }, 'read'],
    ['view + edit, no administer', { edit: true, view: true, pageView: true, pageEdit: true }, 'write'],
    ['administer + edit + view', { administer: true, edit: true, view: true, pageView: true, pageEdit: true }, 'write'],
  ] as Array<[string, Grants, CollabAccess]>)(
    '#542: on an unrestricted page, %s → %s on BOTH paths (the role needs space view; admin needs edit too)',
    async (_n, grants, expected) => {
      const c: Case = { name: _n, grants, lineage: 'open' };
      expect(await connectDecision(c)).toBe(expected);
      expect(revalidateDecision(c)).toBe(expected);
    },
  );

  it('wiki-v2 #751 (was the #537 accepted asymmetry): a revoked session is DENY on BOTH paths', async () => {
    // The connect re-checks the collab token's session row (#537); since #751 decideCollabAccess takes the same fact,
    // so an already-open collab socket no longer outlives a sign-out, a revoke or an expiry.
    const c: Case = {
      name: 'revoked session',
      grants: { edit: true, view: true, pageView: true, pageEdit: true },
      sessionRevoked: true,
    };
    expect(await connectDecision(c)).toBe('deny');
    expect(revalidateDecision(c)).toBe('deny');
    // control: the same facts with a live session write on both paths
    expect(await connectDecision({ ...c, sessionRevoked: false })).toBe('write');
    expect(revalidateDecision({ ...c, sessionRevoked: false })).toBe('write');
  });

  it('wiki-v2 #751: a revoked session is DENY on both paths on a trashed page and with the page missing', async () => {
    const grants = { edit: true, view: true, pageView: true, pageEdit: true };
    for (const c of [
      { name: 'revoked, trashed', page: { ...livePage, deletedAt: new Date() }, grants, sessionRevoked: true },
      { name: 'revoked, page missing', page: null, grants, sessionRevoked: true },
    ] as Case[]) {
      expect(await connectDecision(c)).toBe('deny');
      expect(revalidateDecision(c)).toBe('deny');
    }
  });

  it('wiki-v2 #751: a failed session read is DENY at connect (fail closed) but UNKNOWN on revalidation', async () => {
    const c: Case = {
      name: 'session read fails',
      grants: { edit: true, view: true, pageView: true, pageEdit: true },
      sessionReadFails: true,
    };
    expect(await connectDecision(c)).toBe('deny');
    expect(revalidateDecision(c)).toBe('unknown');
    // read-only facts too: unknown, never `read` (a `read` would leave a read-only connection open for good)
    const reader: Case = { ...c, grants: { view: true, pageView: true } };
    expect(await connectDecision(reader)).toBe('deny');
    expect(revalidateDecision(reader)).toBe('unknown');
  });

  it('a PDP failure is DENY at connect (fail closed) but UNKNOWN on revalidation (no mass eviction)', async () => {
    const c: Case = {
      name: 'pdp down',
      grants: { edit: true, view: true, pageView: true, pageEdit: true },
      pdpFails: true,
    };
    expect(await connectDecision(c)).toBe('deny');
    expect(revalidateDecision(c)).toBe('unknown');
  });

  it('#696: the connect-time PDP failure is a 503 (retryable), never a deny-shaped Unauthorized/NotFound', async () => {
    const c: Case = {
      name: 'pdp down',
      grants: { edit: true, view: true, pageView: true, pageEdit: true },
      pdpFails: true,
    };
    const authz = authzFor(c) as any;
    const ext = new AuthenticationExtension(
      { verifyJwt: async () => ({ sub: USER, workspaceId: WS, sessionId: SID }) } as any,
      { findById: async () => liveUser } as any,
      { findById: async () => livePage } as any,
      new PdpSpaceMemberRepo({} as any, {} as any, {} as any, {} as any, authz),
      new PdpPagePermissionRepo(dbFor(c), {} as any, {} as any, authz),
      sessionsFor(c),
      unrated(),
    );
    const data = { documentName: `page.${PAGE}`, token: 't', connectionConfig: { readOnly: false } } as any;
    await expect(ext.onAuthenticate(data)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('#524: a failed lineage read on an unplaced page is DENY at connect but UNKNOWN on revalidation', async () => {
    const c: Case = {
      name: 'lineage read fails',
      grants: { edit: true, view: true },
      lineage: 'error',
    };
    expect(await connectDecision(c)).toBe('deny');
    expect(revalidateDecision(c)).toBe('unknown');
  });

  it('#524: a failed lineage read is never consulted for a page the PDP places', async () => {
    const c: Case = {
      name: 'placed, lineage read would fail',
      grants: { edit: true, view: true, pageView: true, pageEdit: true },
      lineage: 'error',
    };
    expect(await connectDecision(c)).toBe('write');
    expect(revalidateDecision(c)).toBe('write');
  });

  it('non-vacuity: the lineage decides the unplaced cases (both paths flip together)', async () => {
    const base: Case = {
      name: 'unplaced writer',
      grants: { edit: true, view: true },
    };
    const open = { ...base, lineage: 'open' as const };
    const restricted = { ...base, lineage: 'restricted' as const };
    expect(await connectDecision(open)).toBe('write');
    expect(revalidateDecision(open)).toBe('write');
    expect(await connectDecision(restricted)).toBe('deny');
    expect(revalidateDecision(restricted)).toBe('deny');
  });
});

// wiki-v2 #751 (PR 972 review): the open-connection decision the revalidator acts on. A failed session read decides
// nothing, but it never delays what the permissions alone decide on a WRITABLE connection.
describe('decideOpenCollabAccess: a failed session read never delays a permission narrowing (#751)', () => {
  const user = { deactivatedAt: null, deletedAt: null };
  const page = { deletedAt: null };
  const space = { administer: false, edit: true, view: true };
  const facts = (over: Record<string, unknown> = {}) =>
    ({ user, page, space, pagePerms: { view: true, edit: true, locked: false }, lineageRestricted: null, sessionLive: null, ...over }) as never;
  const reader = { space: { administer: false, edit: false, view: true } };
  const writable = { readOnly: false };
  const readOnly = { readOnly: true };

  it('a writable connection the permissions make read-only is read, whatever the session read did', () => {
    expect(decideOpenCollabAccess(facts(reader), writable)).toBe('read');
    expect(decideOpenCollabAccess(facts({ page: { deletedAt: new Date() } }), writable)).toBe('read'); // trashed
    expect(decideCollabAccess(facts(reader))).toBe('unknown'); // the bare decision stays unknown
  });

  it('every other failed session read stays unknown: a still-permitted writer, and any read-only connection', () => {
    expect(decideOpenCollabAccess(facts(), writable)).toBe('unknown');
    expect(decideOpenCollabAccess(facts(reader), readOnly)).toBe('unknown');
    expect(decideOpenCollabAccess(facts(), readOnly)).toBe('unknown');
  });

  it('with the session known it is exactly decideCollabAccess', () => {
    for (const sessionLive of [true, false]) {
      for (const over of [{}, reader, { page: null }, { space: null }]) {
        for (const conn of [writable, readOnly]) {
          expect(decideOpenCollabAccess(facts({ ...over, sessionLive }), conn)).toBe(decideCollabAccess(facts({ ...over, sessionLive })));
        }
      }
    }
  });

  it('a definite deny from another fact still wins over a failed session read', () => {
    expect(decideOpenCollabAccess(facts({ user: null }), writable)).toBe('deny');
    expect(decideOpenCollabAccess(facts({ space: { administer: false, edit: false, view: false } }), writable)).toBe('deny');
  });
});
