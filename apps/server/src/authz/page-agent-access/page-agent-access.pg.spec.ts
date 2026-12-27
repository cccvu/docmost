import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { AuthzOutboxInstaller } from '../../service-bridge/authz-outbox.installer';
import { PageCycleGuardInstaller } from '../../service-bridge/page-cycle-guard.installer';
import { PageRestrictionGuardInstaller } from '../../service-bridge/page-restriction-guard.installer';
import { PageAuthzStateService } from '../../service-bridge/page-authz-state.service';
import { mapOutboxRow } from '../../service-bridge/authz-change-event';
import {
  bootstrapSchema,
  mkReadModelDb,
  mkReadModelPg,
  requirePg,
  uuid,
} from '../../service-bridge/read-model-pg.testkit';
import { PageRestrictionService } from '../page-restriction/page-restriction.service';
import { aclVersionOf, readAclState } from '../page-restriction/acl-state';
import {
  AGENT_ACCESS_DISABLED_EVENT,
  AGENT_ACCESS_ENABLED_EVENT,
  AGENT_VETO_CLEARED_EVENT,
  AGENT_VETO_SET_EVENT,
} from '../page-restriction/acl-audit';
import { agentAccessTablesCurrent, installAgentAccessTables } from './agent-access.installer';
import { AGENT_ACCESS_VETOED_CODE, PageAgentAccessService } from './page-agent-access.service';

/**
 * Real-Postgres proof of per-page agent access (#1180) over the real outbox, cycle and restriction guards:
 *  - the versioned installer creates both tables once (a second run is a no-op) and their cascades hold: unrestrict,
 *    purge and a user delete drop opt-ins and the veto;
 *  - every APPLIED write (enable, disable, veto set, veto clear) commits exactly ONE outbox row, an UPDATE of the
 *    page's `page_access` (mapped to `PageRestrictionChanged{restricted:true}`), and one audit row; a no-op commits none;
 *  - the veto deletes the page's opt-ins and refuses enable (409 `agent_access_vetoed`); clearing it brings none back;
 *  - remove-permission deletes the removed person's opt-in in its own transaction, while a re-role (update) and a
 *    re-add (add's delete and re-insert) keep it; the ACL version never moves with opt-in or veto state;
 *  - `pages/state` answers `agentOptInUserIds` (deleted accounts left out); info and list answer their exact shapes,
 *    and "cannot view" is the same 404 as "not found".
 * Self-skips without AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI lane runs it in band.
 */
const d = requirePg('page agent access');

const SCHEMA = 'page_agent_access_pg_spec';
const WS = uuid(100);
const SPACE = uuid(1);
const ADMIN = uuid(10);
const ANA = uuid(11);
const BEN = uuid(12);
const CY = uuid(13);
const P = uuid(200);
const OPEN = uuid(201);
const MISSING = uuid(299);

d('per-page agent access on real Postgres (#1180)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let svc: PageAgentAccessService;
  let acl: PageRestrictionService;
  let state: PageAuthzStateService;
  /** What the PDP answers, per `permission:resourceType` (default allow); `null` = it cannot answer. */
  let pdp: Record<string, boolean> | null;
  let pdpCalls: number;
  const audit: Array<{ event: string; resourceId?: string; metadata?: Record<string, unknown> }> = [];

  const user = (id: string) => ({ id, workspaceId: WS }) as never;
  const outbox = async () =>
    (await pg<{ op: string; tableName: string; payload: unknown; id: number }[]>`
      select id, op, table_name as "tableName", payload from authz_outbox order by id`).map((r) => ({ ...r }));
  const optIns = async (pageId = P) =>
    (
      await pg<{ userId: string }[]>`
        select o.user_id as "userId" from ccc_page_agent_optin o join page_access pa on pa.id = o.page_access_id
         where pa.page_id = ${pageId} order by o.user_id`
    ).map((r) => r.userId);
  const vetoRows = async () => (await pg`select 1 from ccc_page_agent_veto`).length;
  const restrict = async (pageId = P) => {
    await pg`insert into page_access (page_id, workspace_id, space_id, access_level) values (${pageId}, ${WS}, ${SPACE}, 'members')`;
    const [{ id }] = await pg<{ id: string }[]>`select id from page_access where page_id = ${pageId}`;
    for (const [u, role] of [[ANA, 'reader'], [BEN, 'writer']]) {
      await pg`insert into page_permissions (page_access_id, user_id, role) values (${id}, ${u}, ${role})`;
    }
    return id;
  };
  /** Runs `fn` and answers the outbox rows it committed. */
  const rowsOf = async (fn: () => Promise<unknown>) => {
    const before = (await outbox()).length;
    await fn();
    return (await outbox()).slice(before);
  };
  const expectOneTouch = (rows: Array<{ op: string; tableName: string; id: number; payload: unknown }>, pageId = P) => {
    expect(rows.map((r) => [r.tableName, r.op])).toEqual([['page_access', 'UPDATE']]);
    const ev = mapOutboxRow({ id: rows[0].id, op: rows[0].op, tableName: rows[0].tableName, payload: rows[0].payload } as never);
    expect(ev).toMatchObject({ type: 'PageRestrictionChanged', pageId, restricted: true });
  };
  const pageState = async (pageId = P) => (await state.read({ pageIds: [pageId] })).pages[0];

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    appPg = mkReadModelPg(SCHEMA, 4);
    db = mkReadModelDb(appPg);
    await pg`create table users (id uuid primary key, email varchar, name varchar, avatar_url varchar, role varchar, deleted_at timestamptz)`;
    await pg`create table groups (id uuid primary key, name varchar)`;
    await pg`create table spaces (id uuid primary key, name varchar, slug varchar, workspace_id uuid not null, deleted_at timestamptz)`;
    await pg`
      create table space_members (
        id uuid primary key default gen_random_uuid(), user_id uuid, group_id uuid,
        space_id uuid not null references spaces (id) on delete cascade, role varchar not null, deleted_at timestamptz
      )`;
    await pg`create table group_users (id uuid primary key default gen_random_uuid(), user_id uuid not null, group_id uuid not null)`;
    await pg`
      create table pages (
        id uuid primary key, slug_id varchar, title varchar, icon varchar, cover_photo varchar, position varchar,
        parent_page_id uuid references pages (id) on delete cascade, creator_id uuid, last_updated_by_id uuid,
        space_id uuid not null references spaces (id) on delete cascade, workspace_id uuid not null,
        is_locked boolean not null default false, is_base boolean not null default false, contributor_ids uuid[],
        content jsonb, text_content text, ydoc bytea,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
        deleted_at timestamptz, deleted_by_id uuid
      )`;
    await pg`
      create table page_access (
        id uuid primary key default gen_random_uuid(),
        page_id uuid not null unique references pages (id) on delete cascade, workspace_id uuid not null,
        space_id uuid not null references spaces (id) on delete cascade, access_level varchar not null,
        creator_id uuid, created_at timestamptz not null default now(), updated_at timestamptz not null default now()
      )`;
    await pg`
      create table page_permissions (
        id uuid primary key default gen_random_uuid(),
        page_access_id uuid not null references page_access (id) on delete cascade,
        user_id uuid references users (id) on delete cascade, group_id uuid, role varchar not null, added_by_id uuid,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now()
      )`;
    await pg`insert into spaces (id, workspace_id) values (${SPACE}, ${WS})`;
    await (new AuthzOutboxInstaller(db as never, 'remote') as unknown as { install(): Promise<void> }).install();
    await new PageCycleGuardInstaller(db as never, 'remote').install();
    await new PageRestrictionGuardInstaller(db as never, 'remote').install();

    const authz = {
      tryCheckBulk: async (_s: unknown, checks: Array<{ permission: string; resourceType: string }>) => {
        pdpCalls++;
        if (pdp === null) return null;
        const answers = pdp;
        return checks.map((c) => answers[`${c.permission}:${c.resourceType}`] ?? true);
      },
      settleProjection: async () => ({ status: 'confirmed' as const }),
    };
    const sink = { log: async (row: never) => void audit.push(row) };
    const pageRepo = new PageRepo(db as never, {} as never, { emit: () => true } as never);
    svc = new PageAgentAccessService(db as never, pageRepo, 'remote', authz as never, sink as never);
    acl = new PageRestrictionService(
      db as never,
      pageRepo,
      new PagePermissionRepo(db as never, {} as never, {} as never),
      { createForUser: async () => ({ cannot: () => false }) } as never,
      'remote',
      authz as never,
    );
    state = new PageAuthzStateService(db as never);
  });

  afterAll(async () => {
    await db?.destroy();
    await pg?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await pg`delete from pages`;
    await pg`delete from users`;
    await pg`delete from authz_outbox`;
    for (const [id, name] of [[ADMIN, 'Admin'], [ANA, 'Ana'], [BEN, 'Ben'], [CY, 'Cy']]) {
      await pg`insert into users (id, name, avatar_url) values (${id}, ${name}, ${id === ANA ? 'a.png' : null})`;
    }
    await pg`insert into pages (id, space_id, workspace_id) values (${P}, ${SPACE}, ${WS}), (${OPEN}, ${SPACE}, ${WS})`;
    pdp = {};
    pdpCalls = 0;
    audit.length = 0;
  });

  describe('the installer', () => {
    it('is current after boot, and a second run changes nothing', async () => {
      await installAgentAccessTables(db);
      expect(await agentAccessTablesCurrent(db)).toBe(true);
      expect(await installAgentAccessTables(db)).toBe(false);
    });

    it('re-installs when a table loses its stamp (a tables-only install is not vacuously current)', async () => {
      await pg`comment on table ccc_page_agent_veto is null`;
      expect(await agentAccessTablesCurrent(db)).toBe(false);
      expect(await installAgentAccessTables(db)).toBe(true);
      expect(await agentAccessTablesCurrent(db)).toBe(true);
    });
  });

  describe('enable and disable', () => {
    beforeAll(async () => {
      await installAgentAccessTables(db);
    });

    it('enable writes the opt-in with exactly one outbox row and one audit row; pages/state lists it; the ACL version stays', async () => {
      await restrict();
      const before = aclVersionOf(P, await readAclState(db, P));
      const rows = await rowsOf(() => svc.enableAgentAccess(P, user(ANA)));
      expectOneTouch(rows);
      expect(await optIns()).toEqual([ANA]);
      expect(audit.map((a) => [a.event, a.resourceId])).toEqual([[AGENT_ACCESS_ENABLED_EVENT, P]]);
      expect(JSON.stringify(audit[0])).not.toMatch(/title/i);
      expect((await pageState()).agentOptInUserIds).toEqual([ANA]);
      expect(aclVersionOf(P, await readAclState(db, P))).toBe(before);
    });

    it('a repeated enable is a no-op: no outbox row, no audit row', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(ANA));
      audit.length = 0;
      expect(await rowsOf(() => svc.enableAgentAccess(P, user(ANA)))).toEqual([]);
      expect(audit).toEqual([]);
    });

    it('enable needs the page itself restricted (400 not_restricted), and writes nothing', async () => {
      const rows = await rowsOf(() =>
        expect(svc.enableAgentAccess(OPEN, user(ANA))).rejects.toBeInstanceOf(BadRequestException),
      );
      expect(rows).toEqual([]);
    });

    it('enable needs the caller’s live page view: without it, the same 404 as a missing page', async () => {
      await restrict();
      pdp = { 'view:page': false };
      const denied = await svc.enableAgentAccess(P, user(CY)).catch((e) => e);
      const missing = await svc.enableAgentAccess(MISSING, user(CY)).catch((e) => e);
      expect(denied).toBeInstanceOf(NotFoundException);
      expect(missing).toBeInstanceOf(NotFoundException);
      expect(denied.getResponse()).toEqual(missing.getResponse());
      expect(await optIns()).toEqual([]);
    });

    it('any viewer may opt in (a group or binding holder has no grant row): the gate is PDP view, not a grant', async () => {
      await restrict();
      expect(await rowsOf(() => svc.enableAgentAccess(P, user(CY)))).toHaveLength(1);
      expect(await optIns()).toEqual([CY]);
    });

    it('a PDP outage refuses enable with a 503 and writes nothing', async () => {
      await restrict();
      pdp = null;
      const rows = await rowsOf(() => expect(svc.enableAgentAccess(P, user(ANA))).rejects.toMatchObject({ status: 503 }));
      expect(rows).toEqual([]);
      expect(await optIns()).toEqual([]);
    });

    it('disable removes only the caller’s own row (one outbox row), with no PDP call — it works in an outage', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(ANA));
      await svc.enableAgentAccess(P, user(BEN));
      audit.length = 0;
      pdp = null;
      pdpCalls = 0;
      const rows = await rowsOf(() => svc.disableAgentAccess(P, user(ANA)));
      expectOneTouch(rows);
      expect(pdpCalls).toBe(0);
      expect(await optIns()).toEqual([BEN]);
      expect(audit.map((a) => a.event)).toEqual([AGENT_ACCESS_DISABLED_EVENT]);
    });

    it('disable with nothing to remove (no opt-in, an open page, a missing page) is the same silent no-op', async () => {
      await restrict();
      for (const pageId of [P, OPEN, MISSING]) {
        expect(await rowsOf(() => svc.disableAgentAccess(pageId, user(ANA)))).toEqual([]);
      }
      expect(audit).toEqual([]);
    });
  });

  describe('the veto', () => {
    beforeAll(async () => {
      await installAgentAccessTables(db);
    });

    it('set deletes every opt-in in the same write (one outbox row) and then refuses enable with 409 agent_access_vetoed', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(ANA));
      await svc.enableAgentAccess(P, user(BEN));
      audit.length = 0;
      expectOneTouch(await rowsOf(() => svc.setAgentVeto(P, user(ADMIN))));
      expect(await optIns()).toEqual([]);
      expect((await pageState()).agentOptInUserIds).toEqual([]);
      expect(audit).toEqual([expect.objectContaining({ event: AGENT_VETO_SET_EVENT, metadata: expect.objectContaining({ optInsRemoved: 2 }) })]);
      const err = await svc.enableAgentAccess(P, user(ANA)).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: AGENT_ACCESS_VETOED_CODE });
      expect(await optIns()).toEqual([]);
    });

    it('a repeated set is a no-op; clear writes one outbox row and brings no opt-in back; enable works again', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(ANA));
      await svc.setAgentVeto(P, user(ADMIN));
      expect(await rowsOf(() => svc.setAgentVeto(P, user(ADMIN)))).toEqual([]);
      audit.length = 0;
      expectOneTouch(await rowsOf(() => svc.clearAgentVeto(P, user(ADMIN))));
      expect(audit.map((a) => a.event)).toEqual([AGENT_VETO_CLEARED_EVENT]);
      expect(await vetoRows()).toBe(0);
      expect(await optIns()).toEqual([]);
      expect(await rowsOf(() => svc.clearAgentVeto(P, user(ADMIN)))).toEqual([]);
      await svc.enableAgentAccess(P, user(ANA));
      expect(await optIns()).toEqual([ANA]);
    });

    it('a PDP outage refuses set, clear and the list with a 503 (never the 403 refusal) and writes nothing', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(ANA));
      pdp = null;
      const rows = await rowsOf(async () => {
        await expect(svc.setAgentVeto(P, user(ADMIN))).rejects.toMatchObject({ status: 503 });
        await expect(svc.clearAgentVeto(P, user(ADMIN))).rejects.toMatchObject({ status: 503 });
        await expect(svc.listOptIns({ pageId: P }, user(ADMIN))).rejects.toMatchObject({ status: 503 });
      });
      expect(rows).toEqual([]);
      expect(await vetoRows()).toBe(0);
      expect(await optIns()).toEqual([ANA]);
    });

    it('set and clear need space#administer (403), and set needs a restricted page (400)', async () => {
      await restrict();
      pdp = { 'administer:space': false };
      await expect(svc.setAgentVeto(P, user(ANA))).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.clearAgentVeto(P, user(ANA))).rejects.toBeInstanceOf(ForbiddenException);
      pdp = {};
      await expect(svc.setAgentVeto(OPEN, user(ADMIN))).rejects.toBeInstanceOf(BadRequestException);
      expect(await vetoRows()).toBe(0);
    });
  });

  describe('lifecycle', () => {
    beforeAll(async () => {
      await installAgentAccessTables(db);
    });

    it('remove-permission deletes the removed person’s opt-in in its transaction; others keep theirs', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(ANA));
      await svc.enableAgentAccess(P, user(BEN));
      await acl.removePermission({ pageId: P, userIds: [ANA] }, user(ADMIN));
      expect(await optIns()).toEqual([BEN]);
    });

    it('remove-permission naming a viewer with NO grant row keeps their opt-in (nothing changed, nothing signalled)', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(CY)); // CY views through a group or binding: no page_permissions row
      expect(await rowsOf(() => acl.removePermission({ pageId: P, userIds: [CY] }, user(ADMIN)))).toEqual([]);
      expect(await optIns()).toEqual([CY]);
    });

    it('a re-role (update) and a re-add (add deletes and re-inserts the grant) keep the opt-in', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(ANA));
      await acl.updatePermission({ pageId: P, userId: ANA, role: 'writer' }, user(ADMIN));
      expect(await optIns()).toEqual([ANA]);
      await acl.addPermission({ pageId: P, userIds: [ANA], role: 'reader' }, user(ADMIN));
      expect(await optIns()).toEqual([ANA]);
    });

    it('unrestrict drops the opt-ins and the veto (cascade); pages/state answers []', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(ANA));
      await pg`insert into ccc_page_agent_veto (page_access_id) select id from page_access where page_id = ${P}`;
      await acl.unrestrict(P, user(ADMIN));
      expect(await pg`select 1 from ccc_page_agent_optin`).toHaveLength(0);
      expect(await vetoRows()).toBe(0);
      expect((await pageState()).agentOptInUserIds).toEqual([]);
    });

    it('a purge and a user delete cascade; a soft-deleted account is left out of pages/state and the list', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(ANA));
      await svc.enableAgentAccess(P, user(BEN));
      await svc.enableAgentAccess(P, user(CY));
      await pg`update users set deleted_at = now() where id = ${BEN}`;
      expect((await pageState()).agentOptInUserIds).toEqual([ANA, CY]);
      expect((await svc.listOptIns({ pageId: P }, user(ADMIN))).items.map((i) => i.userId)).toEqual([ANA, CY]);
      await pg`delete from users where id = ${CY}`;
      expect(await optIns()).toEqual([ANA, BEN]);
      await pg`delete from pages where id = ${P}`;
      expect(await pg`select 1 from ccc_page_agent_optin`).toHaveLength(0);
      expect(await pageState()).toMatchObject({ exists: false, agentOptInUserIds: [] });
    });

    it('pages/state answers [] for an open page', async () => {
      expect((await pageState(OPEN)).agentOptInUserIds).toEqual([]);
    });
  });

  describe('the two reads', () => {
    beforeAll(async () => {
      await installAgentAccessTables(db);
    });

    it('info answers exactly {applicable, optedIn, vetoed, canManageVeto} for the caller only', async () => {
      await restrict();
      await svc.enableAgentAccess(P, user(ANA));
      pdp = { 'administer:space': false };
      expect(await svc.info(P, user(ANA))).toStrictEqual({ applicable: true, optedIn: true, vetoed: false, canManageVeto: false });
      expect(await svc.info(P, user(BEN))).toStrictEqual({ applicable: true, optedIn: false, vetoed: false, canManageVeto: false });
      pdp = {};
      await svc.setAgentVeto(P, user(ADMIN));
      expect(await svc.info(P, user(ADMIN))).toStrictEqual({ applicable: true, optedIn: false, vetoed: true, canManageVeto: true });
      expect(await svc.info(OPEN, user(ADMIN))).toStrictEqual({ applicable: false, optedIn: false, vetoed: false, canManageVeto: false });
    });

    it('info: cannot view (and not an admin) is the same 404 as a missing page; a PDP outage is 503', async () => {
      await restrict();
      pdp = { 'view:page': false, 'administer:space': false };
      const denied = await svc.info(P, user(CY)).catch((e) => e);
      const missing = await svc.info(MISSING, user(CY)).catch((e) => e);
      expect(denied).toBeInstanceOf(NotFoundException);
      expect(denied.getResponse()).toEqual(missing.getResponse());
      pdp = null;
      await expect(svc.info(P, user(ANA))).rejects.toMatchObject({ status: 503 });
    });

    it('list: admins only, {userId, name, avatarUrl} rows (no e-mail), cursor-paged by user id', async () => {
      await restrict();
      for (const u of [ANA, BEN, CY]) await svc.enableAgentAccess(P, user(u));
      const first = await svc.listOptIns({ pageId: P, limit: 2 }, user(ADMIN));
      expect(first.items).toStrictEqual([
        { userId: ANA, name: 'Ana', avatarUrl: 'a.png' },
        { userId: BEN, name: 'Ben', avatarUrl: null },
      ]);
      expect(first.meta).toMatchObject({ limit: 2, hasNextPage: true, hasPrevPage: false, prevCursor: null });
      const second = await svc.listOptIns({ pageId: P, limit: 2, cursor: first.meta.nextCursor! }, user(ADMIN));
      expect(second.items.map((i) => i.userId)).toEqual([CY]);
      expect(second.meta).toMatchObject({ hasNextPage: false, hasPrevPage: true, nextCursor: null });
      await expect(svc.listOptIns({ pageId: P, cursor: 'not-a-cursor!' }, user(ADMIN))).rejects.toBeInstanceOf(BadRequestException);
      pdp = { 'administer:space': false };
      await expect(svc.listOptIns({ pageId: P }, user(ANA))).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
