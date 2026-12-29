import * as postgres from 'postgres';
import { Kysely } from 'kysely';
import { Body, Controller, HttpCode, Post, Provider, ValidationPipe } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

// The comment service and CommentResolutionModule import the gateway (and its module), whose runtime requires pull in
// the collab WebSocket stack (lib0 ESM).
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class CollaborationGateway {} }));
jest.mock('../../collaboration/collaboration.module', () => ({ CollaborationModule: class CollaborationModule {} }));

import { CommentRepo } from '@docmost/db/repos/comment/comment.repo';
import { CollaborationGateway } from '../../collaboration/collaboration.gateway';
import { CommentService } from '../../core/comment/comment.service';
import { CreateCommentDto } from '../../core/comment/dto/create-comment.dto';
import { UpdateCommentDto } from '../../core/comment/dto/update-comment.dto';
import { requirePg, uuid, mkReadModelPg, bootstrapSchema, mkReadModelDb } from '../../service-bridge/read-model-pg.testkit';
import { isExponentForm, jsonbOverBudgetSql } from '../page-write/jsonb-number-budget';
import { CommentResolutionModule } from './comment-resolution.module';

/**
 * #1493, the issue's own path, on real Postgres 18 through the production driver stack: a native comment create or
 * update whose content would expand past the jsonb number budget is refused 422 before its row is written (the
 * interceptors CommentResolutionModule registers, the real `CommentService` and `CommentRepo`); a legitimate scientific
 * comment is stored exactly; and a direct `CommentRepo` write over the budget stores its exponent-form numbers as null,
 * however the jsonb parameter is sent. Self-skips without AUTHZ_TEST_PG_URL.
 */
const d = requirePg('comment content budget (#1493)');

const SCHEMA = 'comment_content_budget_pg_spec';
const PAGE = { id: uuid(14933), spaceId: uuid(14934), workspaceId: uuid(14935) };
const USER = { id: uuid(14936), name: 'Commenter' };

/** A comment body: a paragraph whose text holds "1e+21", and a node attribute carrying `nums`. */
const comment = (nums: unknown[]) => ({
  type: 'doc',
  content: [{ type: 'paragraph', attrs: { nums }, content: [{ type: 'text', text: 'see 1e+21' }] }],
});
/** 213 × 1e308: 65,817 characters of expanded number text, just past the 65,536 budget. */
const OVER = (): number[] => new Array(213).fill(1e308);
const nulled = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v, (_k, x: unknown) => (typeof x === 'number' && isExponentForm(x) ? null : x)));

d('comment content budget on real Postgres (#1493)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let repo: CommentRepo;
  let app: NestFastifyApplication;

  /** The interceptors the module registers as APP_INTERCEPTOR: dropping the registration drops them here too. */
  const registeredInterceptors = (): Provider[] =>
    (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, CommentResolutionModule) as Provider[]).filter(
      (p) => (p as { provide?: unknown }).provide === APP_INTERCEPTOR,
    );

  @Controller('comments')
  class CommentController {
    constructor(private readonly comments: CommentService) {}
    @HttpCode(200)
    @Post('create')
    create(@Body() dto: CreateCommentDto) {
      return this.comments.create({ page: PAGE as never, workspaceId: PAGE.workspaceId, user: USER as never }, dto);
    }
    @HttpCode(200)
    @Post('update')
    async update(@Body() dto: UpdateCommentDto) {
      return this.comments.update(await this.comments.findById(dto.commentId), dto, USER as never);
    }
  }

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 1);
    appPg = mkReadModelPg(SCHEMA, 1); // one connection: the second identical insert reuses its prepared statement
    db = mkReadModelDb(appPg);
    await pg`create table users (id uuid primary key, name varchar, avatar_url varchar)`;
    await pg`
      create table comments (
        id uuid primary key default gen_random_uuid(), content jsonb, selection varchar, type varchar,
        creator_id uuid, page_id uuid not null, parent_comment_id uuid, workspace_id uuid not null, space_id uuid not null,
        resolved_at timestamptz, resolved_by_id uuid, created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(), edited_at timestamptz, deleted_at timestamptz
      )`;
    await pg`insert into users (id, name) values (${USER.id}, ${USER.name})`;
    repo = new CommentRepo(db as never);
    const queue = { add: jest.fn(async () => undefined) };
    const service = new CommentService(repo, {} as never, { emitCommentEvent: jest.fn() } as never, {} as never, queue as never, queue as never);
    const moduleRef = await Test.createTestingModule({
      controllers: [CommentController],
      providers: [
        { provide: CommentService, useValue: service },
        { provide: CollaborationGateway, useValue: { isQuiesced: () => false } },
        ...registeredInterceptors(),
      ],
    }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, stopAtFirstError: true, transform: true }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await pg?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    await pg`delete from comments`;
  });

  const post = (route: 'create' | 'update', body: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/comments/${route}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ ...(route === 'create' ? { pageId: PAGE.id, type: 'page' } : {}), ...body }),
    });
  const rows = async () => pg<{ id: string; t: string }[]>`select id, content::text as t from comments order by created_at`;

  it('the interceptor is registered and the harness is real: a clean comment is inserted', async () => {
    expect(registeredInterceptors().length).toBeGreaterThanOrEqual(2);
    const res = await post('create', { content: JSON.stringify(comment([1, 2])) });
    expect(res.statusCode).toBe(200);
    expect(await rows()).toHaveLength(1);
  });

  it('create over the budget: 422 content_too_complex, no row', async () => {
    const res = await post('create', { content: JSON.stringify(comment(OVER())) });
    expect(res.statusCode).toBe(422);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'content_too_complex', reason: 'number_budget' });
    expect(await rows()).toHaveLength(0);
  });

  it('create nested deeper than 512: 422, no row', async () => {
    const deep = '['.repeat(600) + ']'.repeat(600);
    const res = await post('create', { content: deep });
    expect(res.statusCode).toBe(422);
    expect(await rows()).toHaveLength(0);
  });

  it('update over the budget: 422, the stored content is unchanged', async () => {
    const created = await post('create', { content: JSON.stringify(comment([1])) });
    const id = JSON.parse(created.body).id as string;
    const before = (await rows())[0].t;
    const res = await post('update', { commentId: id, content: JSON.stringify(comment(OVER())) });
    expect(res.statusCode).toBe(422);
    expect((await rows())[0].t).toBe(before);
  });

  it('a legitimate scientific comment (6.02e23, 1e-7, a string "1e+21" beside a real 1e21) is stored exactly', async () => {
    const value = comment([6.02e23, 1e-7, '1e+21', 1e21, 120]);
    const res = await post('create', { content: JSON.stringify(value) });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse((await rows())[0].t)).toEqual(value);
  });

  describe('a direct CommentRepo write (no caller to refuse) is bounded by the driver serializer', () => {
    const insert = (content: unknown) =>
      repo.insertComment({ content, pageId: PAGE.id, workspaceId: PAGE.workspaceId, spaceId: PAGE.spaceId, creatorId: USER.id } as never);

    it('over the budget: exponent-form numbers null, plain numbers and strings kept', async () => {
      const value = comment([...OVER(), '1e+21', 1e21, 120]);
      await insert(value);
      const stored = JSON.parse((await rows())[0].t);
      expect(stored).toEqual(nulled(value));
      expect(stored.content[0].attrs.nums.slice(-3)).toEqual(['1e+21', null, 120]);
      expect(stored.content[0].content[0].text).toBe('see 1e+21');
    });

    it('the same insert twice on one connection (prepared statement), and via sql.json: every row bounded', async () => {
      await insert(comment(OVER()));
      await insert(comment(OVER()));
      await appPg`
        insert into comments (content, page_id, workspace_id, space_id)
        values (${appPg.json(comment(OVER()) as never)}, ${PAGE.id}, ${PAGE.workspaceId}, ${PAGE.spaceId})`;
      const all = await rows();
      expect(all).toHaveLength(3);
      for (const r of all) expect(r.t.length).toBeLessThan(2000);
      const [over] = await pg<{ n: string }[]>`select count(*)::text as n from comments where ${pg.unsafe(jsonbOverBudgetSql('content'))}`;
      expect(over.n).toBe('0');
    });
  });
});
