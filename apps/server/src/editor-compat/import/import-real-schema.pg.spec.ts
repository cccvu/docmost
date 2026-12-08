import * as postgres from 'postgres';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { performance } from 'node:perf_hooks';
import { CamelCasePlugin, Kysely, Migrator, type Migration } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';

/**
 * wiki-v2 issue 1035 on real Postgres, on the REAL Docmost schema (every migration in src/database/migrations, run here)
 * plus the fork's own triggers on `pages` (the authz outbox, the restriction and cycle guards):
 *
 *   1. The cleanup a rolled-back import queues (DELETE_PAGE_ATTACHMENTS for each page whose attachment pass began, seam
 *      #176) runs for page ids that NEVER became pages: the import uploads (rows in `attachments`, objects in storage)
 *      before its insert transaction, and that transaction rolled back. The job's real handler
 *      (`AttachmentService.handleDeletePageAttachments`) must remove those rows and delete their objects, with no page row
 *      to join to (`attachments.page_id` has no foreign key, so the rows exist at all).
 *   2. How long the insert phase of an import at the 10,000-page cap takes: the REAL `processGenericImport` (page spill,
 *      `executeTx`, `boundImportInsert`'s statement and lock timeouts, the importer re-check through `PdpSpaceMemberRepo`)
 *      writes 10,000 pages and 10,000 backlinks into the real `pages` table, with its indexes and triggers. Each statement
 *      in that transaction is cancelled at 60 s (`IMPORT_INSERT_STATEMENT_TIMEOUT_MS`); the whole phase must stay far
 *      below that. Only the converter (the child process) and the PDP are doubles. The measured time is printed.
 *
 * Self-skips without AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres and runs the pg specs in band.
 */
const PG_URL = process.env.AUTHZ_TEST_PG_URL;
const d = PG_URL ? describe : describe.skip;

describe('real-PG import on the real schema gate', () => {
  it('is not vacuous: runs against a real Postgres when the CI lane requires it', () => {
    if (process.env.AUTHZ_REQUIRE_PG === '1') expect(PG_URL).toBeTruthy();
  });
});

// The converter (the child process) is a double: each page's content is sized like an ordinary page.
const TEXT = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(36); // ~2 KB of text a page
jest.mock('../content-parse/content-parse.service', () => {
  const actual = jest.requireActual('../content-parse/content-parse.service');
  return { ...actual, batchConversion: () => ({ mockQueue: true }), untrustedMarkdownToHtml: async (md: string) => md };
});
jest.mock('./metadata-engine', () => ({ readImportMetadata: async () => null }));
jest.mock('../../integrations/import/services/import-attachment.service', () => ({ ImportAttachmentService: class {} }));
jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-') }));
jest.mock('./import-format-engine', () => {
  const actual = jest.requireActual('./import-format-engine');
  return {
    ...actual,
    // one backlink a page, to the archive's first page (10,000 pairs inserted with the pages)
    formatImportPage: async (o: { html: string; sourcePageId: string; workspaceId: string; filePathToPageMetaMap: Map<string, { id: string }> }) => {
      const first = o.filePathToPageMetaMap.values().next().value as { id: string };
      return { html: o.html, backlinks: [{ sourcePageId: o.sourcePageId, targetPageId: first.id, workspaceId: o.workspaceId }], pageIcon: undefined };
    },
    parseImportPage: async () => {
      const text = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(36);
      return {
        title: null,
        prosemirrorJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
        textContent: text,
        ydoc: Buffer.alloc(2_400, 7),
      };
    },
  };
});

import { FileImportTaskService } from '../../integrations/import/services/file-import-task.service';
import { PageService } from '../../core/page/services/page.service';
import { BacklinkRepo } from '@docmost/db/repos/backlink/backlink.repo';
import { AttachmentRepo } from '@docmost/db/repos/attachment/attachment.repo';
import { AttachmentService } from '../../core/attachment/services/attachment.service';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { PdpSpaceMemberRepo } from '../../authz/pdp-space-member.repo';
import { AuthzOutboxInstaller } from '../../service-bridge/authz-outbox.installer';
import { PageCycleGuardInstaller } from '../../service-bridge/page-cycle-guard.installer';
import { PageRestrictionGuardInstaller } from '../../service-bridge/page-restriction-guard.installer';
import { IMPORT_INSERT_STATEMENT_TIMEOUT_MS } from './import-deadline';
import { MAX_IMPORT_PAGES } from './import-bounds';

// PageService imports the collab gateway, whose ESM graph jest cannot load; only nextPagePosition is used here.
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class {} }));

jest.setTimeout(600_000);

const SCHEMA = 'import_real_schema_pg_spec';
const MIGRATIONS = join(__dirname, '..', '..', 'database', 'migrations');
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const WS = uuid(1);
const SPACE = uuid(2);
const IMPORTER = uuid(3);

d('zip import on the real Docmost schema (wiki-v2 #1035)', () => {
  let admin: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  const mkPg = (max: number, app: string): postgres.Sql =>
    postgres(PG_URL as string, {
      max,
      onnotice: () => {},
      connection: { search_path: `${SCHEMA}, public`, application_name: app },
    }) as unknown as postgres.Sql;

  beforeAll(async () => {
    const b = postgres(PG_URL as string, { max: 1, onnotice: () => {} });
    await b`drop schema if exists ${b(SCHEMA)} cascade`;
    await b`create schema ${b(SCHEMA)}`;
    await b.end({ timeout: 5 });
    admin = mkPg(2, 'import-real-schema-admin');
    appPg = mkPg(3, 'import-real-schema-app');
    db = new Kysely<any>({ dialect: new PostgresJSDialect({ postgres: appPg }), plugins: [new CamelCasePlugin()] });

    // every Docmost migration, in name order, exactly as `migrate.ts` runs them (without the CamelCasePlugin)
    const migrationDb = new Kysely<any>({ dialect: new PostgresJSDialect({ postgres: mkPg(1, 'import-real-schema-migrate') }) });
    try {
      const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
      expect(files.length).toBeGreaterThan(40);
      const migrator = new Migrator({
        db: migrationDb,
        provider: {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          getMigrations: async () => Object.fromEntries(files.map((f) => [f.replace(/\.ts$/, ''), require(join(MIGRATIONS, f)) as Migration])),
        },
      });
      const { error, results } = await migrator.migrateToLatest();
      if (error) throw error;
      expect(results?.every((r) => r.status === 'Success')).toBe(true);
    } finally {
      await migrationDb.destroy();
    }
    // the fork's triggers on `pages` and `page_access`, as a remote-mode boot installs them
    await (new AuthzOutboxInstaller(db as never, 'remote') as unknown as { install(): Promise<void> }).install();
    await new PageCycleGuardInstaller(db as never, 'remote').install();
    await new PageRestrictionGuardInstaller(db as never, 'remote').install();

    await admin`insert into workspaces (id, name) values (${WS}, 'Acme')`;
    await admin`insert into users (id, email, workspace_id) values (${IMPORTER}, 'importer@example.test', ${WS})`;
    await admin`insert into spaces (id, name, slug, workspace_id) values (${SPACE}, 'Eng', 'eng', ${WS})`;
    await admin`insert into space_members (user_id, space_id, role) values (${IMPORTER}, ${SPACE}, 'writer')`;
  });

  afterAll(async () => {
    await db?.destroy();
    await admin?.end({ timeout: 5 });
  });

  describe('the rolled-back import cleanup, for page ids that never became pages', () => {
    const attachment = (n: number, pageId: string) => ({
      id: uuid(10_000 + n),
      filePath: `${WS}/files/${uuid(10_000 + n)}/img-${n}.png`,
      fileName: `img-${n}.png`,
      pageId,
    });

    it('removes each never-created page’s attachment rows and deletes their objects; other pages’ attachments stay', async () => {
      const rolledBack = [uuid(500), uuid(501)]; // ids a rolled-back import gave its pages: no `pages` row, ever
      const other = uuid(502); // another page's attachment (no page row either): never touched by the cleanup above
      const rows = [attachment(1, rolledBack[0]), attachment(2, rolledBack[0]), attachment(3, rolledBack[1]), attachment(4, other)];
      for (const r of rows) {
        await admin`insert into attachments (id, file_path, file_name, file_ext, type, creator_id, workspace_id, space_id, page_id)
          values (${r.id}, ${r.filePath}, ${r.fileName}, '.png', 'file', ${IMPORTER}, ${WS}, ${SPACE}, ${r.pageId})`;
      }
      expect(await admin`select id from pages where id = any(${[...rolledBack, other]}::uuid[])`).toHaveLength(0);

      const deleted: string[] = [];
      const storage = { delete: jest.fn(async (path: string) => void deleted.push(path)) };
      const service = new AttachmentService(
        storage as never,
        new AttachmentRepo(db as never),
        {} as never,
        {} as never,
        {} as never,
        db as never,
        {} as never,
      );
      // what the attachment queue's processor runs for each queued DELETE_PAGE_ATTACHMENTS job
      for (const pageId of rolledBack) await service.handleDeletePageAttachments(pageId);

      expect(deleted.sort()).toEqual([rows[0].filePath, rows[1].filePath, rows[2].filePath].sort());
      const left = await admin`select id, page_id from attachments order by id`;
      expect(left.map((r) => ({ id: r.id, pageId: r.page_id }))).toEqual([{ id: rows[3].id, pageId: other }]);
      // a job for a page with nothing left is a no-op (the queue may run it twice)
      await service.handleDeletePageAttachments(rolledBack[0]);
      expect(storage.delete).toHaveBeenCalledTimes(3);
    });
  });

  describe('the insert phase of an import at the 10,000-page cap', () => {
    let extractDir: string;
    beforeAll(() => {
      extractDir = mkdtempSync(join(tmpdir(), 'docmost-extract-'));
      // 100 folders, each with its own page (the folder claims it) and 99 children: 100 + 9,900 = 10,000 pages, 2 levels
      for (let i = 0; i < 100; i++) {
        mkdirSync(join(extractDir, `s${i}`));
        writeFileSync(join(extractDir, `s${i}.html`), `<p>${TEXT}</p>`);
        for (let j = 0; j < 99; j++) writeFileSync(join(extractDir, `s${i}`, `p${j}.html`), `<p>${TEXT}</p>`);
      }
    });
    afterAll(() => rmSync(extractDir, { recursive: true, force: true }));

    it('writes 10,000 pages and their backlinks in one transaction, far below the 60 s statement timeout', async () => {
      // the PDP double answers from the importer's live membership
      const fakeAuthz = {
        tryCheckBulk: async (subject: { externalId: string }, checks: Array<{ resourceId: string }>) => {
          const r = await admin`select role from space_members where user_id = ${subject.externalId} and space_id = ${checks[0].resourceId}`;
          const role = r[0]?.role as string | undefined;
          return [role === 'admin', role === 'admin' || role === 'writer', !!role];
        },
      };
      const repo = new PdpSpaceMemberRepo(db as never, {} as never, {} as never, {} as never, fakeAuthz as never);
      const spaceAbility = new SpaceAbilityFactory(repo);
      const queued: string[] = [];
      const emitted: Array<{ pageIds: string[] }> = [];
      const task = new FileImportTaskService(
        {} as never,
        {} as never,
        { nextPagePosition: (spaceId: string, parent?: string, trx?: unknown) => PageService.prototype.nextPagePosition.call({ db }, spaceId, parent, trx as never) } as never,
        new BacklinkRepo(db as never, {} as never),
        db as never,
        { rewriteAttachments: async ({ html }: { html: string }) => ({ html, linkTargets: [] }) } as never,
        { get: (token: unknown) => (token === SpaceAbilityFactory ? spaceAbility : undefined) } as never,
        { emit: (_name: string, payload: { pageIds: string[] }) => void emitted.push(payload) } as never,
        { logBatchWithContext: () => undefined } as never,
        { add: async (_name: string, data: { pageId: string }) => void queued.push(data.pageId) } as never,
      );
      (task as any).logger = { log: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };

      // the insert phase is the import's one transaction: timed from its BEGIN to its COMMIT
      const realTransaction = db.transaction.bind(db);
      let insertMs = -1;
      (db as any).transaction = () => {
        const builder = realTransaction();
        return {
          execute: async (fn: (trx: unknown) => Promise<unknown>) => {
            const t0 = performance.now();
            try {
              return await builder.execute(fn as never);
            } finally {
              insertMs = performance.now() - t0;
            }
          },
        };
      };
      const t0 = performance.now();
      try {
        await task.processGenericImport({
          extractDir,
          fileTask: { id: 'task-1', source: 'generic', spaceId: SPACE, workspaceId: WS, creatorId: IMPORTER } as never,
        });
      } finally {
        delete (db as any).transaction;
      }
      const totalMs = performance.now() - t0;

      const [{ pages }] = await admin`select count(*)::int as pages from pages where space_id = ${SPACE}`;
      const [{ backlinks }] = await admin`select count(*)::int as backlinks from backlinks`;
      const [{ children }] = await admin`select count(*)::int as children from pages where parent_page_id is not null`;
      expect(pages).toBe(MAX_IMPORT_PAGES);
      expect(children).toBe(9_900);
      expect(backlinks).toBe(MAX_IMPORT_PAGES); // one a page (the first page's to itself included)
      expect(emitted).toHaveLength(1);
      expect(queued).toEqual([]);
      console.log(
        `wiki-v2 #1035 insert phase: ${MAX_IMPORT_PAGES.toLocaleString('en-US')} pages + ${backlinks.toLocaleString('en-US')} backlinks in ` +
          `${(insertMs / 1000).toFixed(2)} s (BEGIN to COMMIT; the whole import with converter doubles ${(totalMs / 1000).toFixed(2)} s)`,
      );
      expect(insertMs).toBeGreaterThan(0);
      // far below the per-statement timeout, which the whole phase does not even have to meet
      expect(insertMs).toBeLessThan(IMPORT_INSERT_STATEMENT_TIMEOUT_MS / 2);
    });
  });
});
