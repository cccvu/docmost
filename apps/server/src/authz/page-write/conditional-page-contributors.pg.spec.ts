import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageService } from '../../core/page/services/page.service';
import { PG_URL, uuid, mkReadModelPg, bootstrapSchema, mkReadModelDb } from '../../service-bridge/read-model-pg.testkit';

// PageService and the controller import the collab gateway, whose lib0/hocuspocus ESM graph jest cannot load; the
// gateway is a double here (the same stub the other page-write pg specs use).
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class {} }));

import { ConditionalPageController, ConditionalUpdatePageDto } from './conditional-page.controller';

/**
 * wiki-v2 #645 / #1093 on real Postgres: a `/v1` content write that also carries a title. The content store that the
 * apply runs merges the page's contributors into the row (the websocket editors whose edits it persisted, and the
 * creator: persistence.extension.ts); the controller's metadata write that follows starts from the row re-read AFTER
 * the apply, so that merge is kept and the caller is added to it. Starting from the page read before the apply would
 * write the older contributor list back over the merge. The real PageRepo and PageService.update on a real row; the
 * collab apply is a double that stores the way the content store does (the same merge, through the same repo call).
 * Self-skips without AUTHZ_TEST_PG_URL; the `docmost-authz-pg` CI job provides Postgres.
 */
const d = PG_URL ? describe : describe.skip;

describe('real-PG conditional content write contributors', () => {
  it('is not vacuous: runs against a real Postgres when the CI lane requires it', () => {
    if (process.env.AUTHZ_REQUIRE_PG === '1') expect(PG_URL).toBeTruthy();
  });
});

const SCHEMA = 'conditional_page_contributors_pg_spec';
const WS = uuid(100);
const SPACE = uuid(50);
const PAGE = uuid(645);
const CREATOR = uuid(901);
const EDITOR = uuid(902); // a websocket editor whose edit the store persists
const CALLER = uuid(903); // the /v1 caller
const DOC = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] };

d('ConditionalPageController on real Postgres: contributors after a titled content write (#645, #1093)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let controller: ConditionalPageController;

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    appPg = mkReadModelPg(SCHEMA, 4);
    db = mkReadModelDb(appPg);
    await pg`create table users (id uuid primary key, name varchar, avatar_url varchar)`;
    await pg`create table spaces (id uuid primary key, name varchar, slug varchar, workspace_id uuid not null)`;
    await pg`
      create table pages (
        id uuid primary key, slug_id varchar, title varchar, icon varchar, cover_photo varchar, position varchar,
        parent_page_id uuid references pages (id), creator_id uuid, last_updated_by_id uuid,
        space_id uuid not null references spaces (id), workspace_id uuid not null,
        is_locked boolean not null default false, is_base boolean not null default false, contributor_ids uuid[],
        content jsonb, text_content text, ydoc bytea, created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(), deleted_at timestamptz
      )`;
    await pg`insert into users (id, name) values (${CREATOR}, 'Creator'), (${EDITOR}, 'Editor'), (${CALLER}, 'Caller')`;
    await pg`insert into spaces (id, name, slug, workspace_id) values (${SPACE}, 'Space', 'space', ${WS})`;

    const events = { emit: () => true };
    const pageRepo = new PageRepo(db as never, {} as never, events as never);
    const queue = { add: async () => undefined };
    const pageService = new PageService(
      pageRepo,
      {} as never,
      {} as never,
      db as never,
      {} as never,
      queue as never,
      queue as never,
      queue as never,
      events as never,
      { isQuiesced: () => false } as never,
      {} as never,
      {} as never,
    );
    // The apply: the store persists EDITOR's live edit with the write, merging contributors as the content store does
    // (existing ∪ the websocket editors it persisted ∪ the creator), through the same PageRepo call.
    const gateway = {
      conditionalUpdatePageContent: async (pageId: string, opts: { prosemirrorJson: unknown }) => {
        const row = await pageRepo.findById(pageId);
        const contributorIds = Array.from(new Set([...(row.contributorIds ?? []), EDITOR, row.creatorId]));
        await pageRepo.updatePage({ content: opts.prosemirrorJson as never, lastUpdatedById: EDITOR, contributorIds }, pageId);
        return { applied: true };
      },
      isQuiesced: () => false,
    };
    controller = new ConditionalPageController(
      pageRepo,
      pageService,
      { validateCanEdit: async () => ({ hasRestriction: false }) } as never,
      gateway as never,
      {} as never,
      db as never,
    );
  });

  afterAll(async () => {
    await db?.destroy();
    await pg?.end({ timeout: 5 });
  });

  it('keeps the store’s contributor merge and adds the caller; the title is written', async () => {
    await pg`
      insert into pages (id, slug_id, title, space_id, workspace_id, creator_id, last_updated_by_id, contributor_ids, content)
      values (${PAGE}, 'slug-645', 'Old title', ${SPACE}, ${WS}, ${CREATOR}, ${CREATOR}, ${[CREATOR]}::uuid[], ${pg.json(DOC)})`;
    // a json replace with a title, as the relay sends it (the content an object)
    const dto = { pageId: PAGE, content: DOC, format: 'json', operation: 'replace', title: 'New title' } as unknown as ConditionalUpdatePageDto;
    const res = await controller.conditionalUpdate(dto, { id: CALLER } as never);
    expect(res).toMatchObject({ id: PAGE, title: 'New title' });
    const [row] = await pg<{ title: string; contributor_ids: string[]; last_updated_by_id: string }[]>`
      select title, contributor_ids, last_updated_by_id from pages where id = ${PAGE}`;
    expect(row.title).toBe('New title');
    expect([...row.contributor_ids].sort()).toEqual([CREATOR, EDITOR, CALLER].sort());
    expect(row.last_updated_by_id).toBe(CALLER);
  });
});
