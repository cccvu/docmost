import * as net from 'net';
import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { ForbiddenException, HttpException, Logger } from '@nestjs/common';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageService } from '../../core/page/services/page.service';
import { AuthzOutboxInstaller } from '../../service-bridge/authz-outbox.installer';
import { requirePg, uuid, mkReadModelPg, bootstrapSchema, mkReadModelDb } from '../../service-bridge/read-model-pg.testkit';

// PageService imports the collab gateway, whose lib0/hocuspocus ESM graph jest cannot load; create never touches it.
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class {} }));

import { IdempotentPageCreateController } from './idempotent-page-create.controller';
import { IdempotencyLedgerInstaller } from './idempotency-ledger.installer';
import { IdempotencyLedgerService, namespaceDigest, sha256hex, userPrincipal } from './idempotency-ledger.service';
import { jsonToText } from '../../collaboration/collaboration.util';
import { ClsServiceManager } from 'nestjs-cls';
import { bindCreateEffectsPort } from '../page-write/create-under-parent';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import { PdpPagePermissionRepo } from '../pdp-page-permission.repo';
import { HttpAuthzClient } from '../http-authz.client';

/**
 * #616 `POST /api/pages/idempotent-create` on real Postgres, through the REAL upstream create path (PageService /
 * PageRepo with the caller transaction) and the real authz outbox trigger:
 *   - the same key twice → ONE page; the retry is `replayed: true` with the same id and re-runs nothing (no insert, no
 *     PAGE_CREATED event, no watcher, no audit, no outbox row);
 *   - the same key concurrently → ONE page, both answers carry its id (one of them waited inside its INSERT);
 *   - a first attempt that rolls back leaves no page, no ledger row and no outbox row, and its waiting twin creates;
 *   - the same key with a different body → 409 `idempotency_key_reused`, nothing created;
 *   - the key is bound to the fork-authenticated user: another user (or another namespace) with the same key, the same
 *     namespace string and the same body gets its OWN page — never the first caller's;
 *   - a ledger row held elsewhere past lock_timeout → 503 `engine_busy`, nothing created;
 *   - a parent row held past lock_timeout → 503 `engine_busy`, nothing created, and the one busy line is
 *     `IDEMPOTENT_CREATE_BUSY` (never `PAGE_CREATE_BUSY`, which is the unkeyed create's);
 *   - content is parsed before the transaction and stored exactly as the native create stores it;
 *   - #1172: the replay of the caller's own restricted create while the settle is pending answers as the first time
 *     did (`pending`, no view check); once their own writer grant is gone, the replay is view-checked again;
 *   - a view check the PDP cannot answer (the real `PdpPagePermissionRepo` over the real `HttpAuthzClient`, whose
 *     platform refuses the connection) after a fresh create commits → the page, pending; its replay → the 503.
 * Self-skips without AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres.
 */
const d = requirePg('idempotent page create');

const SCHEMA = 'idempotent_page_create_pg_spec';
const WS = uuid(100);
const S1 = uuid(50);
const ALICE = uuid(900);
const BOB = uuid(901);
const WORKSPACE = { id: WS } as never;
const FP = 'd'.repeat(64);
const FP2 = 'e'.repeat(64);

d('IdempotentPageCreateController on real Postgres (#616)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let controller: IdempotentPageCreateController;
  let pageRepo: PageRepo;
  let pageService: PageService;
  /** Runs inside the create's transaction right after the page insert (the creator-watcher insert). */
  let inCreate: (() => Promise<void>) | null = null;
  const events: string[] = [];
  const watchers: string[] = [];
  const audits: string[] = [];
  /** What the stubbed view check answers (the PDP has not placed a page it refuses). */
  let canView = true;

  const user = (id: string) => ({ id }) as never;
  const body = (over: Record<string, unknown> = {}) =>
    ({
      spaceId: S1,
      title: 'Keyed page',
      idempotencyKey: 'key-1',
      idempotencyNamespace: `user:${ALICE}`,
      fingerprint: FP,
      ...over,
    }) as never;
  const pages = () =>
    pg<{ id: string; title: string; creatorId: string }[]>`
      select id, title, creator_id as "creatorId" from pages order by created_at`;
  const ledgerRows = () =>
    pg<{ resourceId: string | null }[]>`select resource_id as "resourceId" from ccc_idempotency_ledger`;
  const outboxPages = async () =>
    (await pg<{ c: number }[]>`select count(*)::int as c from authz_outbox where table_name = 'pages'`)[0].c;
  const waitForLockWaiter = async () => {
    for (let i = 0; i < 150; i++) {
      const [{ c }] = await pg<{ c: number }[]>`select count(*)::int as c from pg_locks where not granted`;
      if (c > 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('no session ever waited on a lock');
  };
  const outcome = (p: Promise<unknown>): Promise<string> =>
    p.then(
      (r) => `${(r as { replayed: boolean }).replayed ? 'replayed' : 'created'}:${(r as { id: string }).id}`,
      (e) =>
        e instanceof HttpException
          ? `${e.getStatus()}:${(e.getResponse() as { code?: string }).code ?? ''}`
          : `error:${(e as { code?: string }).code ?? (e as Error).message}`,
    );

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 2);
    appPg = mkReadModelPg(SCHEMA, 8);
    db = mkReadModelDb(appPg);
    await pg`create table spaces (id uuid primary key, name varchar, slug varchar, workspace_id uuid not null, deleted_at timestamptz)`;
    await pg`
      create table space_members (
        id uuid primary key default gen_random_uuid(), user_id uuid, group_id uuid,
        space_id uuid not null references spaces (id) on delete cascade, role varchar not null, deleted_at timestamptz
      )`;
    await pg`create table group_users (id uuid primary key default gen_random_uuid(), user_id uuid not null, group_id uuid not null)`;
    await pg`
      create table pages (
        id uuid primary key default gen_random_uuid(), slug_id varchar, title varchar, icon varchar, cover_photo varchar,
        position varchar, parent_page_id uuid references pages (id) on delete cascade, creator_id uuid,
        last_updated_by_id uuid, space_id uuid not null references spaces (id) on delete cascade,
        workspace_id uuid not null, is_locked boolean not null default false, is_base boolean not null default false,
        contributor_ids uuid[], content jsonb, text_content text, ydoc bytea,
        created_at timestamptz not null default clock_timestamp(), updated_at timestamptz not null default now(),
        deleted_at timestamptz, deleted_by_id uuid
      )`;
    await pg`
      create table page_access (
        id uuid primary key default gen_random_uuid(), page_id uuid not null unique references pages (id) on delete cascade,
        workspace_id uuid not null, space_id uuid not null, access_level varchar not null, creator_id uuid
      )`;
    await pg`
      create table page_permissions (
        id uuid primary key default gen_random_uuid(), page_access_id uuid not null references page_access (id) on delete cascade,
        user_id uuid, group_id uuid, role varchar not null, added_by_id uuid
      )`;
    await pg`insert into spaces (id, workspace_id) values (${S1}, ${WS})`;

    await (new AuthzOutboxInstaller(db as never, 'remote') as unknown as { install(): Promise<void> }).install();
    await new IdempotencyLedgerInstaller(db as never, 'remote').install();

    const emitter = { emit: (name: string) => (events.push(name), true) };
    pageRepo = new PageRepo(db as never, {} as never, emitter as never);
    const queue = { add: async () => undefined };
    pageService = new PageService(
      pageRepo,
      {} as never,
      {} as never,
      db as never,
      {} as never,
      queue as never,
      queue as never,
      { add: async (job: string) => void events.push(`queued:${job}`) } as never,
      emitter as never,
      {} as never,
      {
        addPageWatchers: async (userIds: string[], pageId: string, _s: string, _w: string, trx: unknown) => {
          expect(trx).toBeDefined(); // the watcher joins the create's transaction
          if (inCreate) {
            const hook = inCreate;
            inCreate = null;
            await hook();
          }
          watchers.push(`${userIds.join(',')}:${pageId}`);
        },
      } as never,
      {} as never,
    );
    const allow = { can: () => true, cannot: () => false };
    controller = new IdempotentPageCreateController(
      db as never,
      pageRepo,
      pageService,
      {
        validateCanEdit: async () => ({ hasRestriction: false }),
        validateCanViewWithPermissions: async () => {
          if (!canView) throw new ForbiddenException();
          return { canEdit: true, hasRestriction: false };
        },
      } as never,
      { createForUser: async () => allow } as never,
      { log: (p: { event: string }) => audits.push(p.event) } as never,
      new IdempotencyLedgerService(),
    );
  });

  afterEach(async () => {
    inCreate = null;
    canView = true;
    events.length = 0;
    watchers.length = 0;
    audits.length = 0;
    await pg`delete from ccc_idempotency_ledger`;
    await pg`delete from pages`;
    await pg`delete from authz_outbox`;
  });

  afterAll(async () => {
    await db?.destroy();
    await pg?.end({ timeout: 5 });
  });

  it('the same key twice: ONE page; the retry replays its id and re-runs nothing', async () => {
    const first = (await controller.create(body(), user(ALICE), WORKSPACE)) as { id: string; replayed: boolean; permissions: unknown };
    expect(first).toMatchObject({ replayed: false, title: 'Keyed page', spaceId: S1, permissions: { canEdit: true, hasRestriction: false } });
    expect({ events: [...events], watchers: [...watchers], audits: [...audits], outbox: await outboxPages() }).toEqual({
      events: ['page.created'],
      watchers: [`${ALICE}:${first.id}`],
      audits: ['page.created'],
      outbox: 1,
    });
    events.length = watchers.length = audits.length = 0;

    const again = (await controller.create(body(), user(ALICE), WORKSPACE)) as { id: string; replayed: boolean };
    expect(again).toEqual({ ...first, replayed: true });
    expect(await pages()).toEqual([{ id: first.id, title: 'Keyed page', creatorId: ALICE }]);
    expect({ events, watchers, audits, outbox: await outboxPages() }).toEqual({ events: [], watchers: [], audits: [], outbox: 1 });
    expect(await ledgerRows()).toEqual([{ resourceId: first.id }]);
  });

  it('the same key concurrently (no choreography): ONE page, both answers carry its id', async () => {
    const results = await Promise.all([0, 1].map(() => outcome(controller.create(body(), user(ALICE), WORKSPACE))));
    const [only] = await pages();
    expect((await pages()).length).toBe(1);
    expect(results.sort()).toEqual([`created:${only.id}`, `replayed:${only.id}`]);
  });

  it('a twin that arrives while the first is inside its create WAITS, then replays the committed page', async () => {
    let twin!: Promise<string>;
    inCreate = async () => {
      twin = outcome(controller.create(body(), user(ALICE), WORKSPACE));
      await waitForLockWaiter();
    };
    const first = await outcome(controller.create(body(), user(ALICE), WORKSPACE));
    const [only] = await pages();
    expect([first, await twin]).toEqual([`created:${only.id}`, `replayed:${only.id}`]);
    expect(audits).toEqual(['page.created']);
  });

  it('a first attempt that rolls back leaves nothing (no page, no ledger row, no outbox row); its waiting twin creates', async () => {
    let twin!: Promise<string>;
    inCreate = async () => {
      twin = outcome(controller.create(body(), user(ALICE), WORKSPACE));
      await waitForLockWaiter();
      throw new Error('the create failed after the insert');
    };
    expect(await outcome(controller.create(body(), user(ALICE), WORKSPACE))).toBe('error:the create failed after the insert');
    const created = await twin;
    const all = await pages();
    expect(all).toHaveLength(1);
    expect(created).toBe(`created:${all[0].id}`);
    expect(await ledgerRows()).toEqual([{ resourceId: all[0].id }]);
    expect(await outboxPages()).toBe(1);
  });

  it('a failed create leaves no ledger row: the retry with the same key creates', async () => {
    inCreate = async () => {
      throw new Error('boom');
    };
    expect(await outcome(controller.create(body(), user(ALICE), WORKSPACE))).toBe('error:boom');
    expect({ pages: await pages(), ledger: await ledgerRows(), outbox: await outboxPages(), audits }).toEqual({
      pages: [],
      ledger: [],
      outbox: 0,
      audits: [],
    });
    expect(await outcome(controller.create(body(), user(ALICE), WORKSPACE))).toMatch(/^created:/);
  });

  it('the same key with a different body → 409 idempotency_key_reused, nothing created', async () => {
    await controller.create(body(), user(ALICE), WORKSPACE);
    expect(await outcome(controller.create(body({ title: 'Other', fingerprint: FP2 }), user(ALICE), WORKSPACE))).toBe(
      '409:idempotency_key_reused',
    );
    expect(await pages()).toHaveLength(1);
  });

  it('bound to the authenticated user: another user with the same key, namespace string and body gets their OWN page', async () => {
    const alice = (await controller.create(body(), user(ALICE), WORKSPACE)) as { id: string };
    const bob = (await controller.create(body(), user(BOB), WORKSPACE)) as { id: string; replayed: boolean; creatorId: string };
    expect(bob.replayed).toBe(false);
    expect(bob.id).not.toBe(alice.id);
    expect(bob.creatorId).toBe(BOB);
    // And the same user under another namespace (e.g. an MCP connection acting for them) is a separate key too.
    const obo = (await controller.create(body({ idempotencyNamespace: `mcp:obo:${ALICE}` }), user(ALICE), WORKSPACE)) as {
      replayed: boolean;
    };
    expect(obo.replayed).toBe(false);
    expect(await pages()).toHaveLength(3);
  });

  it('a ledger row held elsewhere past lock_timeout → 503 engine_busy, nothing created', async () => {
    const side = await appPg.reserve();
    try {
      await side`begin`;
      const ns = namespaceDigest({ workspaceId: WS, principal: userPrincipal(ALICE), namespace: `user:${ALICE}` });
      await side`insert into ccc_idempotency_ledger (namespace_digest, op, key_digest, fingerprint)
                 values (${ns}, 'page.create', ${sha256hex('key-1')}, ${FP})`;
      expect(await outcome(controller.create(body(), user(ALICE), WORKSPACE))).toBe('503:engine_busy');
    } finally {
      await side`rollback`;
      side.release();
    }
    expect(await pages()).toEqual([]);
  });

  it('a parent held past lock_timeout → 503 engine_busy, one IDEMPOTENT_CREATE_BUSY line and no PAGE_CREATE_BUSY', async () => {
    const parent = uuid(11);
    await pg`insert into pages (id, title, space_id, workspace_id, position) values (${parent}, 'Parent', ${S1}, ${WS}, 'a0')`;
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    let busy: string[] = [];
    const side = await appPg.reserve();
    try {
      await side`begin`;
      await side`select id from pages where id = ${parent} for update`;
      expect(await outcome(controller.create(body({ parentPageId: parent }), user(ALICE), WORKSPACE))).toBe('503:engine_busy');
    } finally {
      await side`rollback`;
      side.release();
      busy = warn.mock.calls.map((c) => String(c[0])).filter((m) => /^[A-Z_]+_BUSY /.test(m));
      warn.mockRestore();
    }
    expect(busy).toEqual(['IDEMPOTENT_CREATE_BUSY code=55P03: answered 503 engine_busy']);
    expect((await pages()).map((p) => p.id)).toEqual([parent]);
    expect(await ledgerRows()).toEqual([]);
  }, 15_000);

  it('content is parsed before the transaction and stored as the native create stores it (JSON and HTML)', async () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello json' }] }] };
    const j = (await controller.create(body({ content: doc, format: 'json' }), user(ALICE), WORKSPACE)) as { id: string };
    const [stored] = await pg<{ content: unknown; textContent: string; hasYdoc: boolean }[]>`
      select content, text_content as "textContent", ydoc is not null as "hasYdoc" from pages where id = ${j.id}`;
    expect(stored).toEqual({ content: doc, textContent: jsonToText(doc as never), hasYdoc: true });

    const h = (await controller.create(
      body({ idempotencyKey: 'key-2', content: '<p>hello <strong>html</strong></p>', format: 'html', fingerprint: FP2 }),
      user(ALICE),
      WORKSPACE,
    )) as { id: string; content?: unknown };
    expect(h).not.toHaveProperty('content'); // the native create response carries no content
    const [html] = await pg<{ content: { type: string }; textContent: string }[]>`
      select content, text_content as "textContent" from pages where id = ${h.id}`;
    expect(html.content.type).toBe('doc');
    expect(html.textContent).toContain('hello html');
  });

  describe('the view check after the commit, when the PDP cannot answer (real repo + client, platform unreachable)', () => {
    let realController: IdempotentPageCreateController;
    const savedUrl = process.env.PLATFORM_AUTHZ_URL;
    beforeAll(async () => {
      // A port nothing listens on: every PDP call is a refused connection, `tryCheckBulk` → null → `authzUnavailable`.
      const probe = net.createServer();
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
      const { port } = probe.address() as net.AddressInfo;
      await new Promise<void>((r) => probe.close(() => r()));
      process.env.PLATFORM_AUTHZ_URL = `http://127.0.0.1:${port}`;
      const repo = new PdpPagePermissionRepo(db as never, {} as never, {} as never, new HttpAuthzClient());
      const allow = { can: () => true, cannot: () => false };
      realController = new IdempotentPageCreateController(
        db as never,
        pageRepo,
        pageService,
        new PageAccessService(repo, { createForUser: async () => allow } as never, {} as never),
        { createForUser: async () => allow } as never,
        { log: (p: { event: string }) => audits.push(p.event) } as never,
        new IdempotencyLedgerService(),
      );
    });
    afterAll(() => {
      if (savedUrl === undefined) delete process.env.PLATFORM_AUTHZ_URL;
      else process.env.PLATFORM_AUTHZ_URL = savedUrl;
    });
    const keyed = () => {
      const reply = { header: jest.fn(), sent: false };
      return ClsServiceManager.getClsService()
        .run(() => realController.create(body(), user(ALICE), WORKSPACE, reply as never))
        .then((r) => ({ r: r as { id: string; replayed: boolean; permissions: unknown }, reply }));
    };

    it('a fresh create → the committed page, pending permissions, Authz-Propagation: pending, audited; the replay → 503', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const first = await keyed();
        expect(first.r).toMatchObject({ replayed: false, title: 'Keyed page', permissions: { canEdit: true, hasRestriction: true } });
        expect(first.reply.header).toHaveBeenCalledWith('Authz-Propagation', 'pending');
        expect(await pages()).toEqual([{ id: first.r.id, title: 'Keyed page', creatorId: ALICE }]);
        expect(await ledgerRows()).toEqual([{ resourceId: first.r.id }]);
        expect(audits).toEqual(['page.created']);
        // The PDP really was asked and really failed (the client logs the refused connection).
        expect(error.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringMatching(/^AUTHZ_PDP_CALL_FAILED path=\/authz\/check-bulk failed: /));

        // The replay changed nothing: the PDP's 503 stands, nothing re-run.
        expect(await outcome(keyed().then(({ r }) => r))).toBe('503:');
        expect(await pages()).toHaveLength(1);
        expect(audits).toEqual(['page.created']);
      } finally {
        error.mockRestore();
      }
    });
  });

  describe('#1172 a keyed create under a restricted section, replayed while the settle is still pending', () => {
    const P = uuid(10);
    const settles: string[] = [];
    beforeEach(async () => {
      await pg`insert into pages (id, title, space_id, workspace_id, position) values (${P}, 'Restricted parent', ${S1}, ${WS}, 'a0')`;
      const [{ aid }] = await pg<{ aid: string }[]>`
        insert into page_access (page_id, workspace_id, space_id, access_level) values (${P}, ${WS}, ${S1}, 'members')
        returning id as aid`;
      await pg`insert into page_permissions (page_access_id, user_id, role) values (${aid}, ${ALICE}, 'writer')`;
      bindCreateEffectsPort({
        mode: 'remote',
        settleRestricted: async () => (settles.push('settle'), 'pending'),
        audit: () => void audits.push('page.restricted'),
        settleOpen: async () => undefined,
      });
    });
    afterEach(() => {
      bindCreateEffectsPort(undefined);
      settles.length = 0;
    });
    const keyed = (who = ALICE) => {
      const reply = { header: jest.fn(), sent: false };
      return ClsServiceManager.getClsService()
        .run(() => controller.create(body({ parentPageId: P }), user(who), WORKSPACE, reply as never))
        .then((r) => ({ r: r as { id: string; replayed: boolean; permissions: unknown }, reply }));
    };

    it("the caller's own replay answers as the first time did; without their own writer grant it is view-checked", async () => {
      canView = false; // the PDP has not placed the page: a view check could only refuse it
      const first = await keyed();
      expect(first.r).toMatchObject({ replayed: false, permissions: { canEdit: true, hasRestriction: true } });
      expect(first.reply.header).toHaveBeenCalledWith('Authz-Propagation', 'pending');
      const [child] = await pg<{ id: string }[]>`select id from pages where parent_page_id = ${P}`;
      expect(child.id).toBe(first.r.id);

      const again = await keyed();
      expect(again.r).toEqual({ ...first.r, replayed: true });
      expect(again.reply.header).toHaveBeenCalledWith('Authz-Propagation', 'pending');
      expect(settles).toEqual(['settle', 'settle']);
      expect(audits.filter((a) => a === 'page.restricted')).toHaveLength(1); // never on a replay
      expect(await pg`select id from pages where parent_page_id = ${P}`).toHaveLength(1);

      // Their own writer grant on the page is gone: the replay is no longer theirs to answer from the row.
      await pg`
        delete from page_permissions pp using page_access pa
         where pa.id = pp.page_access_id and pa.page_id = ${first.r.id} and pp.user_id = ${ALICE}`;
      expect(await outcome(keyed().then(({ r }) => r))).toBe('403:');
    });
  });
});
