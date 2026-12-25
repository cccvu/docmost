import * as postgres from 'postgres';
import { ServiceUnavailableException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { SpaceRepo } from '@docmost/db/repos/space/space.repo';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import { SpaceController } from '../core/space/space.controller';
import { SpaceMemberService } from '../core/space/services/space-member.service';
import { PdpSpaceMemberRepo } from './pdp-space-member.repo';
import {
  bootstrapSchema,
  createReadModelTables,
  mkReadModelDb,
  mkReadModelPg,
  requirePg,
  uuid,
} from '../service-bridge/read-model-pg.testkit';

/**
 * CCC authorization integration test — NOT upstream Docmost code.
 *
 * Real-Postgres proof of the native space list (`POST /api/spaces`) in remote mode (#1307):
 *  - the spaces come from the PDP, not the local `space_members` mirror: a space the caller is still a local member
 *    of but the PDP no longer lets them view is absent, and a space granted only by a platform role binding (no
 *    local member row) is listed;
 *  - an archived space (`deleted_at` set, member rows kept) is absent for a reader or writer and kept for a caller
 *    whose strict role there is admin; the local check holds even when the PDP still lists the space for a reader;
 *  - the role column is the strict #542 role from the PDP, never the mirror's;
 *  - order, search filter, member count and cursor paging match upstream's query (the stock repo is the control);
 *  - a PDP that cannot answer is a 503, never an empty or partial list (#716).
 * Lives in the `docmost-authz-pg` CI lane; self-skips without AUTHZ_TEST_PG_URL.
 */
const d = requirePg('PdpSpaceMemberRepo');

const SCHEMA = 'pdp_space_member_repo_pg_spec';
const WS = uuid(100);
const USER = uuid(900);
const OTHER = uuid(901);
const ALPHA = uuid(1); // reader, live
const BRAVO = uuid(2); // writer, archived
const CHARLIE = uuid(3); // admin, archived
const DELTA = uuid(4); // local member row only: the PDP does not list it
const ECHO = uuid(5); // PDP-only (a platform role binding): no local member row
const FOXTROT = uuid(6); // reader, archived, and the PDP's archive marker is missing (still lists view)

type Bits = { view?: boolean; edit?: boolean; administer?: boolean };

d('PdpSpaceMemberRepo native space list on real Postgres (#1307)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let repo: PdpSpaceMemberRepo;
  let stock: SpaceMemberRepo;
  let service: SpaceMemberService;
  /** The PDP's answer per space for USER; `outage` names a call that reports failure (`null`). */
  let grants: Record<string, Bits>;
  let outage: 'lookup' | 'view' | 'edit' | 'administer' | null;
  let filterCalls: Array<{ permission: string; ids: string[] }>;

  const controller = () => new SpaceController({} as any, service, repo, {} as any, {} as any);
  const list = (pagination: Record<string, unknown> = {}) => repo.getUserSpaces(USER, { limit: 20, ...pagination } as any);
  const names = (r: { items: Array<{ name: string }> }) => r.items.map((s) => s.name);

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    appPg = mkReadModelPg(SCHEMA, 2);
    await createReadModelTables(pg);
    await pg`create table groups (id uuid primary key, name varchar, workspace_id uuid)`;
    await pg`create table group_users (id uuid primary key default gen_random_uuid(), user_id uuid not null, group_id uuid not null)`;
    // Docmost's migration creates f_unaccent over the unaccent extension; identity is enough for the filter's shape.
    await pg`create function f_unaccent(text) returns text language sql immutable as 'select $1'`;
    db = mkReadModelDb(appPg);

    // The platform, stubbed at the HTTP-client seam with what HttpAuthzClient's try* methods return (null: failure).
    const authz = {
      tryLookupResources: async (_s: unknown, permission: string, type: string) => {
        expect([permission, type]).toEqual(['view', 'space']);
        if (outage === 'lookup') return null;
        return Object.keys(grants).filter((id) => grants[id].view);
      },
      tryFilterResources: async (_s: unknown, permission: 'view' | 'edit' | 'administer', type: string, ids: string[]) => {
        expect(type).toBe('space');
        filterCalls.push({ permission, ids });
        if (outage === permission) return null;
        return ids.filter((id) => grants[id]?.[permission] === true);
      },
    } as any;
    const spaceRepo = new SpaceRepo(db as any, {} as any);
    repo = new PdpSpaceMemberRepo(db as any, {} as any, spaceRepo, {} as any, authz);
    stock = new SpaceMemberRepo(db as any, {} as any, spaceRepo, {} as any);
    // The real service the route calls; listing spaces touches only the repo.
    service = new SpaceMemberService(repo, {} as any, spaceRepo, {} as any, {} as any, db as any, {} as any);
  });

  beforeEach(async () => {
    outage = null;
    filterCalls = [];
    grants = {
      [ALPHA]: { view: true },
      [BRAVO]: { view: true, edit: true }, // no PDP view after archive in reality; listed here to prove the local check
      [CHARLIE]: { view: true, edit: true, administer: true },
      [ECHO]: { view: true, edit: true },
      [FOXTROT]: { view: true },
    };
    await pg`insert into workspaces (id, name) values (${WS}, 'W')`;
    await pg`insert into spaces (id, name, slug, description, workspace_id, deleted_at) values
      (${ALPHA}, 'Alpha', 'alpha', 'first', ${WS}, null),
      (${BRAVO}, 'Bravo', 'bravo', 'archived project', ${WS}, now()),
      (${CHARLIE}, 'Charlie', 'charlie', 'archived, admin', ${WS}, now()),
      (${DELTA}, 'Delta', 'delta', 'local row only', ${WS}, null),
      (${ECHO}, 'Echo', 'echo', 'binding only', ${WS}, null),
      (${FOXTROT}, 'Foxtrot', 'foxtrot', 'archived, marker missing', ${WS}, now())`;
    // The local mirror: USER is a member of every space but ECHO (admin everywhere, as a stale mirror might say).
    await pg`insert into space_members (user_id, space_id, role) values
      (${USER}, ${ALPHA}, 'admin'), (${USER}, ${BRAVO}, 'admin'), (${USER}, ${CHARLIE}, 'admin'),
      (${USER}, ${DELTA}, 'admin'), (${USER}, ${FOXTROT}, 'admin'), (${OTHER}, ${ALPHA}, 'reader')`;
  });

  afterEach(async () => {
    await pg`delete from group_users`;
    await pg`delete from space_members`;
    await pg`delete from spaces`;
    await pg`delete from workspaces`;
  });

  afterAll(async () => {
    await db?.destroy();
    await pg?.end({ timeout: 5 });
  });

  it('control: the stock repo lists from the mirror, archived spaces and the PDP-less one included', async () => {
    expect(names(await stock.getUserSpaces(USER, { limit: 20 } as any))).toEqual([
      'Alpha',
      'Bravo',
      'Charlie',
      'Delta',
      'Foxtrot',
    ]);
  });

  it('lists the PDP-viewable spaces; an archived one only where the strict role is admin', async () => {
    const r = await list();
    expect(names(r)).toEqual(['Alpha', 'Charlie', 'Echo']);
    // The archived candidates alone were asked about roles, not every viewable space.
    expect(new Set(filterCalls.flatMap((c) => c.ids))).toEqual(new Set([BRAVO, CHARLIE, FOXTROT]));
    // Upstream's row shape: every space column plus the member count.
    const alpha = r.items.find((s) => s.id === ALPHA) as any;
    expect(alpha).toMatchObject({ slug: 'alpha', description: 'first', workspaceId: WS });
    expect(Number(alpha.memberCount)).toBe(2);
    expect(r.meta).toMatchObject({ limit: 20, hasNextPage: false, hasPrevPage: false, nextCursor: null, prevCursor: null });
  });

  it('through the real controller: the membership role is the strict PDP role, never the mirror\'s', async () => {
    const r: any = await controller().getWorkspaceSpaces({ limit: 20 } as any, { id: USER } as any);
    expect(r.items.map((s: any) => [s.name, s.membership])).toEqual([
      ['Alpha', { userId: USER, role: 'reader' }],
      ['Charlie', { userId: USER, role: 'admin' }],
      ['Echo', { userId: USER, role: 'writer' }],
    ]);
  });

  it('a caller the PDP lets view nothing gets upstream\'s empty page (no SQL error on an empty id list)', async () => {
    grants = {};
    const r = await list();
    expect(r.items).toEqual([]);
    expect(r.meta).toMatchObject({ limit: 20, hasNextPage: false, hasPrevPage: false, nextCursor: null, prevCursor: null });
  });

  it('keeps upstream\'s search filter and cursor paging', async () => {
    expect(names(await list({ query: 'binding' }))).toEqual(['Echo']);
    expect(names(await list({ query: 'archived' }))).toEqual(['Charlie']);

    const first = await list({ limit: 1 });
    expect(names(first)).toEqual(['Alpha']);
    expect(first.meta.hasNextPage).toBe(true);
    const second = await list({ limit: 1, cursor: first.meta.nextCursor });
    expect(names(second)).toEqual(['Charlie']);
    const third = await list({ limit: 1, cursor: second.meta.nextCursor });
    expect(names(third)).toEqual(['Echo']);
    expect(third.meta.hasNextPage).toBe(false);
    const back = await list({ limit: 1, beforeCursor: third.meta.prevCursor });
    expect(names(back)).toEqual(['Charlie']);
  });

  it.each(['lookup', 'view', 'edit', 'administer'] as const)(
    '#716: a PDP that cannot answer (%s) is a 503, never an empty or partial list',
    async (which) => {
      outage = which;
      const err = await list().catch((e) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
    },
  );

  it('#716: the role column is a 503 too when the PDP cannot answer', async () => {
    outage = 'edit';
    await expect(repo.getUserRolesForSpaces(USER, [ALPHA])).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
