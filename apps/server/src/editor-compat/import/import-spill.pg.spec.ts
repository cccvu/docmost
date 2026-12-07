import * as postgres from 'postgres';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CamelCasePlugin, Kysely } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';

/**
 * wiki-v2 #1051 on real Postgres: the zip import holds a transaction id only for its insert phase (seam #176).
 *
 * WHY. The authz change feed serves a row only once every older transaction has settled (`xact_id <
 * pg_snapshot_xmin`). The import used to convert every page inside its one transaction, so every access change
 * committed during a large import (revocations included) was withheld for minutes. These cases run the REAL
 * `FileImportTaskService.processGenericImport`, the real page spill, the real `executeTx`, the real outbox installer
 * and the real `AuthzChangeFeedService` against a real engine; only the converter (the child process) and the PDP are
 * doubles. The converter double runs probes at each page:
 *   - another transaction's `space_members` change, committed while the import converts, IS served by the feed (the
 *     import holds no xid then), and
 *   - no session of the importer's pool has a transaction open while any page converts.
 * Anti-vacuity: the same two probes, run from INSIDE the insert transaction (at its pre-COMMIT re-check), see the
 * import's open transaction and the feed WITHHOLDING the row. Also: level order, the root chain rebuilt in the
 * transaction, all-or-nothing on an insert failure, both re-checks refusing a removed or deactivated importer, a
 * revocation between the two checks refused by the second, and a PDP that cannot answer failing closed with the
 * rolled-back import's attachments queued for deletion.
 *
 * Self-skips without AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres and runs the pg specs in band
 * (`pg_snapshot_xmin` is cluster-wide).
 */
const PG_URL = process.env.AUTHZ_TEST_PG_URL;
const d = PG_URL ? describe : describe.skip;

describe('real-PG import spill gate', () => {
  it('is not vacuous: runs against a real Postgres when the CI lane requires it', () => {
    if (process.env.AUTHZ_REQUIRE_PG === '1') expect(PG_URL).toBeTruthy();
  });
});

// ── converter doubles (the child process is not spawned): each page runs `mockProbe` at its two converter calls ──
type Probe = (stage: 'format' | 'parse', file: string) => Promise<void>;
let mockProbe: Probe | null = null;
jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  return { ...actual, batchConversion: () => ({ mockQueue: true }), untrustedMarkdownToHtml: async (md: string) => md };
});
jest.mock('./metadata-engine', () => ({ readImportMetadata: async () => null }));
// ESM-only dependencies jest does not transform (the attachment pass is a double here anyway)
jest.mock('../../integrations/import/services/import-attachment.service', () => ({ ImportAttachmentService: class {} }));
jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-') }));
jest.mock('./import-format-engine', () => {
  const actual = jest.requireActual('./import-format-engine');
  return {
    ...actual,
    formatImportPage: async (o: { html: string; currentFilePath: string; sourcePageId: string; workspaceId: string; filePathToPageMetaMap: Map<string, { id: string }> }) => {
      await mockProbe?.('format', o.currentFilePath);
      const first = o.filePathToPageMetaMap.values().next().value as { id: string };
      return { html: o.html, backlinks: [{ sourcePageId: o.sourcePageId, targetPageId: first.id, workspaceId: o.workspaceId }], pageIcon: undefined };
    },
    parseImportPage: async (html: string) => {
      const file = /data-file="([^"]+)"/.exec(html)?.[1] ?? '';
      await mockProbe?.('parse', file);
      const marker = /data-title="([^"]+)"/.exec(html)?.[1] ?? null;
      return {
        title: marker,
        prosemirrorJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: file }] }] },
        textContent: file,
        ydoc: Buffer.from(`ydoc:${file}`),
      };
    },
  };
});

import { FileImportTaskService } from '../../integrations/import/services/file-import-task.service';
import { PageService } from '../../core/page/services/page.service';
import { BacklinkRepo } from '@docmost/db/repos/backlink/backlink.repo';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { PdpSpaceMemberRepo } from '../../authz/pdp-space-member.repo';
import { AuthzOutboxInstaller } from '../../service-bridge/authz-outbox.installer';
import { AuthzChangeFeedService, maxCommittedPosition } from '../../service-bridge/authz-change-feed.service';
import { ImportTaskFailure } from '../content-parse/import-limits';

jest.setTimeout(60_000);

const SCHEMA = 'import_spill_pg_spec';
const APP = 'import-1051-app'; // the importer's pool, found by application_name in pg_stat_activity
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const WS = uuid(1);
const SPACE = uuid(2);
const IMPORTER = uuid(3);
const OTHER = uuid(4);
const REFUSED = 'Import failed: the importing user can no longer create pages in this space; nothing was imported';

d('zip import on real Postgres: the transaction id is held only for the insert phase (wiki-v2 #1051)', () => {
  const mkPg = (max: number, app: string): postgres.Sql =>
    postgres(PG_URL as string, {
      max,
      onnotice: () => {},
      connection: { search_path: SCHEMA, application_name: app },
      types: { bigint: { to: 20, from: [20, 1700], serialize: (v: number) => v.toString(), parse: (v: string) => Number.parseInt(v) } },
    }) as unknown as postgres.Sql;
  const mkDb = (sql: postgres.Sql) => new Kysely<any>({ dialect: new PostgresJSDialect({ postgres: sql }), plugins: [new CamelCasePlugin()] });

  let admin: postgres.Sql;
  let appPg: postgres.Sql;
  let feedPg: postgres.Sql;
  let db: Kysely<any>;
  let feedDb: Kysely<any>;
  let feed: AuthzChangeFeedService;
  let extractDir: string;

  /** The PDP double: the decision is the importer's live `space_members` row (as the platform's projection of it). */
  const pdp = {
    calls: 0,
    down: (_call: number) => false,
    afterCall: null as null | ((call: number) => Promise<void>),
  };
  const fakeAuthz = {
    tryCheckBulk: async (subject: { externalId: string }, checks: Array<{ resourceId: string }>) => {
      const call = ++pdp.calls;
      let answer: boolean[] | null = null;
      if (!pdp.down(call)) {
        const rows = await admin`select role from space_members where user_id = ${subject.externalId} and space_id = ${checks[0].resourceId} and deleted_at is null`;
        const role = rows[0]?.role as string | undefined;
        answer = [role === 'admin', role === 'admin' || role === 'writer', !!role];
      }
      await pdp.afterCall?.(call);
      return answer;
    },
  };

  const openImportTransactions = async (): Promise<number> => {
    const r = await admin`select count(*)::int as n from pg_stat_activity where application_name = ${APP} and xact_start is not null`;
    return r[0].n as number;
  };
  const importHoldsXid = async (): Promise<boolean> => {
    const r = await admin`select count(*)::int as n from pg_stat_activity where application_name = ${APP} and backend_xid is not null`;
    return (r[0].n as number) > 0;
  };
  /** Commits a membership change in its own transaction; true when the feed then serves it (after `cursor`). */
  let probeUser = 100;
  const memberChangeServed = async (cursor: string): Promise<boolean> => {
    const userId = uuid(probeUser++);
    await admin`insert into users (id, workspace_id) values (${userId}, ${WS})`;
    await admin`insert into space_members (user_id, space_id, role) values (${userId}, ${SPACE}, 'reader')`;
    const res = await feed.getChanges(cursor, 0, 1000);
    return res.events.some((e) => e.type === 'SpaceMemberChanged' && e.userId === userId);
  };

  const files = (spec: Record<string, string>) => {
    for (const [rel, title] of Object.entries(spec)) {
      mkdirSync(join(extractDir, rel, '..'), { recursive: true });
      writeFileSync(join(extractDir, rel), `<p data-file="${rel}"${title ? ` data-title="${title}"` : ''}>${rel}</p>`);
    }
  };

  const makeTask = () => {
    const queued: string[] = [];
    const emitted: unknown[] = [];
    const pageService = {
      nextPagePosition: (spaceId: string, parent?: string, trx?: unknown) =>
        PageService.prototype.nextPagePosition.call({ db }, spaceId, parent, trx as never),
    };
    const repo = new PdpSpaceMemberRepo(db as never, {} as never, {} as never, {} as never, fakeAuthz as never);
    const spaceAbility = new SpaceAbilityFactory(repo);
    const task = new FileImportTaskService(
      {} as never,
      {} as never,
      pageService as never,
      new BacklinkRepo(db as never, {} as never),
      db as never,
      { rewriteAttachments: async ({ html }: { html: string }) => ({ html, linkTargets: [] }) } as never,
      { get: (token: unknown) => (token === SpaceAbilityFactory ? spaceAbility : undefined) } as never,
      { emit: (_name: string, payload: unknown) => void emitted.push(payload) } as never,
      { logBatchWithContext: () => undefined } as never,
      { add: async (_name: string, data: { pageId: string }) => void queued.push(data.pageId) } as never,
    );
    (task as any).logger = { log: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
    const fileTask = { id: 'task-1', source: 'generic', spaceId: SPACE, workspaceId: WS, creatorId: IMPORTER };
    return { task, queued, emitted, run: () => task.processGenericImport({ extractDir, fileTask: fileTask as never }) };
  };

  const importedPages = () => admin`select id, title, position, parent_page_id from pages where creator_id = ${IMPORTER} order by position collate "C"`;

  beforeAll(async () => {
    const b = postgres(PG_URL as string, { max: 1, onnotice: () => {} });
    await b`drop schema if exists ${b(SCHEMA)} cascade`;
    await b`create schema ${b(SCHEMA)}`;
    await b.end({ timeout: 5 });
    admin = mkPg(4, 'import-1051-admin');
    appPg = mkPg(3, APP);
    feedPg = mkPg(2, 'import-1051-feed');
    db = mkDb(appPg);
    feedDb = mkDb(feedPg);
    await admin.unsafe(`
      create table users (id uuid primary key, email varchar, role varchar, workspace_id uuid,
        deactivated_at timestamptz, deleted_at timestamptz);
      create table groups (id uuid primary key, name varchar);
      create table spaces (id uuid primary key, name varchar, slug varchar, workspace_id uuid not null, deleted_at timestamptz);
      create table space_members (id uuid primary key default gen_random_uuid(),
        user_id uuid references users (id) on delete cascade, group_id uuid references groups (id) on delete cascade,
        space_id uuid not null references spaces (id) on delete cascade, role varchar not null, deleted_at timestamptz);
      create table group_users (id uuid primary key default gen_random_uuid(),
        user_id uuid not null references users (id) on delete cascade, group_id uuid not null references groups (id) on delete cascade);
      create table pages (id uuid primary key, slug_id varchar, title varchar check (title is distinct from 'FAIL-INSERT'),
        icon varchar, content jsonb, text_content text, ydoc bytea, position varchar collate "C",
        parent_page_id uuid references pages (id) on delete cascade, space_id uuid not null references spaces (id) on delete cascade,
        workspace_id uuid not null, creator_id uuid, last_updated_by_id uuid, deleted_at timestamptz,
        created_at timestamptz not null default now());
      create table page_access (id uuid primary key default gen_random_uuid(), page_id uuid not null unique references pages (id) on delete cascade,
        workspace_id uuid not null, space_id uuid not null references spaces (id) on delete cascade, access_level varchar not null);
      create table page_permissions (id uuid primary key default gen_random_uuid(),
        page_access_id uuid not null references page_access (id) on delete cascade,
        user_id uuid references users (id) on delete cascade, group_id uuid references groups (id) on delete cascade, role varchar not null);
      create table backlinks (id uuid primary key default gen_random_uuid(), source_page_id uuid not null references pages (id) on delete cascade,
        target_page_id uuid not null references pages (id) on delete cascade, workspace_id uuid not null,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now(), unique (source_page_id, target_page_id));
    `);
    await (new AuthzOutboxInstaller(db as never, 'remote') as unknown as { install(): Promise<void> }).install();
    feed = new AuthzChangeFeedService(feedDb as never, {} as never, 'remote');
  });

  afterAll(async () => {
    await db?.destroy();
    await feedDb?.destroy();
    await admin?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    extractDir = mkdtempSync(join(tmpdir(), 'docmost-extract-'));
    await admin`truncate pages, space_members, users, spaces, backlinks, page_access cascade`;
    await admin`insert into users (id, workspace_id) values (${IMPORTER}, ${WS}), (${OTHER}, ${WS})`;
    await admin`insert into spaces (id, name, slug, workspace_id) values (${SPACE}, 'Eng', 'eng', ${WS})`;
    await admin`insert into space_members (user_id, space_id, role) values (${IMPORTER}, ${SPACE}, 'writer')`;
    pdp.calls = 0;
    pdp.down = () => false;
    pdp.afterCall = null;
    mockProbe = null;
  });
  afterEach(() => rmSync(extractDir, { recursive: true, force: true }));

  it('converts with no transaction open: a concurrent membership change is served DURING the import; inside the insert transaction it is withheld (anti-vacuity)', async () => {
    files({ 'docs/a.html': '', 'docs/a/child.html': '', 'docs/b.html': '' });
    const cursor = await maxCommittedPosition(db as never);
    const duringConversion: Array<{ served: boolean; openTx: number; xid: boolean }> = [];
    mockProbe = async () => {
      duringConversion.push({ served: await memberChangeServed(cursor), openTx: await openImportTransactions(), xid: await importHoldsXid() });
    };
    const insidePhase2: Array<{ served: boolean; openTx: number; xid: boolean }> = [];
    pdp.afterCall = async (call) => {
      // the second decision is the in-transaction re-check, after every insert: the import holds its xid now
      if (call === 2) insidePhase2.push({ served: await memberChangeServed(cursor), openTx: await openImportTransactions(), xid: await importHoldsXid() });
    };
    const { run, emitted } = makeTask();
    await run();
    expect(duringConversion).toHaveLength(6); // two converter calls per page, three pages
    for (const probe of duringConversion) expect(probe).toEqual({ served: true, openTx: 0, xid: false });
    // anti-vacuity: the same probes inside the insert transaction see it open and the feed withholding the row
    expect(insidePhase2).toEqual([{ served: false, openTx: 1, xid: true }]);
    // and once the import committed, the withheld change is served
    const after = await feed.getChanges(cursor, 0, 1000);
    expect(after.events.filter((e) => e.type === 'SpaceMemberChanged')).toHaveLength(7);
    expect(await importedPages()).toHaveLength(3);
    expect(await admin`select count(*)::int as n from backlinks`).toEqual([{ n: 3 }]);
    expect(emitted).toHaveLength(1); // PAGE_CREATED, after COMMIT
  });

  it('inserts in level order (every parent before its child), in one transaction, with the backlinks', async () => {
    files({ 'docs/x/y/z.html': '', 'docs/x/y.html': '', 'docs/x.html': '', 'docs/top.html': '' });
    const cursor = await maxCommittedPosition(db as never);
    await makeTask().run();
    const res = await feed.getChanges(cursor, 0, 1000);
    const created = res.events.filter((e): e is Extract<typeof e, { type: 'PageStructureChanged' }> => e.type === 'PageStructureChanged');
    expect(created).toHaveLength(4);
    const at = new Map(created.map((e, i) => [e.pageId, i]));
    for (const e of created) if (e.parentPageId) expect(at.get(e.parentPageId)!).toBeLessThan(at.get(e.pageId)!);
    // one transaction: every page row (and its outbox row) shares one xact_id
    const xids = new Set(created.map((e) => e.position.split('.')[0]));
    expect(xids.size).toBe(1);
  });

  it('rebuilds the root chain inside the transaction: a root page created while the import converted sorts before it', async () => {
    files({ 'docs/a.html': '', 'docs/b.html': '', 'docs/c.html': '' });
    await admin`insert into pages (id, title, position, space_id, workspace_id, creator_id) values (${uuid(50)}, 'existing', 'a5', ${SPACE}, ${WS}, ${OTHER})`;
    let concurrentPosition = '';
    mockProbe = async (stage) => {
      if (stage !== 'parse' || concurrentPosition) return;
      // another member creates a root page at the end of the space while the import converts
      concurrentPosition = generateJitteredKeyBetween('a5', null);
      await admin`insert into pages (id, title, position, space_id, workspace_id, creator_id) values (${uuid(51)}, 'concurrent', ${concurrentPosition}, ${SPACE}, ${WS}, ${OTHER})`;
    };
    await makeTask().run();
    const roots = (await importedPages()).filter((p) => !p.parent_page_id);
    expect(roots).toHaveLength(3);
    for (const r of roots) expect(r.position > concurrentPosition).toBe(true); // after the concurrent page, never between
    expect(new Set(roots.map((r) => r.position)).size).toBe(3);
  });

  it('is all-or-nothing: an insert that fails rolls back every page and backlink and queues every page for cleanup', async () => {
    files({ 'docs/a.html': '', 'docs/b.html': 'FAIL-INSERT', 'docs/c.html': '' });
    const cursor = await maxCommittedPosition(db as never);
    const { run, queued, emitted } = makeTask();
    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(ImportTaskFailure);
    expect(err.message).toMatch(/^Import failed: docs\/b\.html: /); // the page whose insert failed
    expect(await importedPages()).toHaveLength(0);
    expect(await admin`select count(*)::int as n from backlinks`).toEqual([{ n: 0 }]);
    expect((await feed.getChanges(cursor, 0, 1000)).events).toHaveLength(0); // no outbox row survived
    expect(queued).toHaveLength(3); // every converted page's uploads, the transaction rolled back for certain
    expect(emitted).toHaveLength(0);
  });

  it('the first re-check refuses an importer removed from the space or deactivated, before any insert', async () => {
    for (const revoke of [
      () => admin`delete from space_members where user_id = ${IMPORTER}`,
      () => admin`update space_members set role = 'reader' where user_id = ${IMPORTER}`,
      () => admin`update users set deactivated_at = now() where id = ${IMPORTER}`,
    ]) {
      files({ 'docs/a.html': '', 'docs/b.html': '' });
      let revoked = false;
      mockProbe = async () => {
        if (!revoked) await revoke(); // while the import converts
        revoked = true;
      };
      const { run, queued } = makeTask();
      const err = await run().catch((e) => e);
      expect(err?.message).toBe(REFUSED);
      expect(await importedPages()).toHaveLength(0);
      expect(queued).toHaveLength(2);
      // reset the importer for the next case
      await admin`update users set deactivated_at = null where id = ${IMPORTER}`;
      await admin`delete from space_members where user_id = ${IMPORTER}`;
      await admin`insert into space_members (user_id, space_id, role) values (${IMPORTER}, ${SPACE}, 'writer')`;
    }
  });

  it('a revocation between the first check and COMMIT is refused by the in-transaction check: nothing commits', async () => {
    files({ 'docs/a.html': '', 'docs/b.html': '' });
    pdp.afterCall = async (call) => {
      if (call === 1) await admin`delete from space_members where user_id = ${IMPORTER}`; // right after the first check
    };
    const { run, queued, emitted } = makeTask();
    const err = await run().catch((e) => e);
    expect(err?.message).toBe(REFUSED);
    expect(pdp.calls).toBe(2);
    expect(await importedPages()).toHaveLength(0);
    expect(queued).toHaveLength(2);
    expect(emitted).toHaveLength(0);
  });

  it('a deactivation between the first check and COMMIT is refused by the in-transaction check', async () => {
    files({ 'docs/a.html': '' });
    pdp.afterCall = async (call) => {
      if (call === 1) await admin`update users set deactivated_at = now() where id = ${IMPORTER}`;
    };
    const err = await makeTask().run().catch((e) => e);
    expect(err?.message).toBe(REFUSED);
    expect(await importedPages()).toHaveLength(0);
  });

  it('a PDP that cannot answer fails the import closed (rolled back, retry message, every page queued for cleanup)', async () => {
    for (const downAt of [1, 2]) {
      files({ 'docs/a.html': '', 'docs/b.html': '' });
      pdp.calls = 0;
      pdp.down = (call) => call === downAt;
      const { run, queued, emitted } = makeTask();
      const err = await run().catch((e) => e);
      expect(err).toBeInstanceOf(ImportTaskFailure);
      expect(err.message).toBe('Import failed: authorization is temporarily unavailable; retry shortly');
      expect(await importedPages()).toHaveLength(0);
      expect(queued).toHaveLength(2);
      expect(emitted).toHaveLength(0);
    }
  });
});
