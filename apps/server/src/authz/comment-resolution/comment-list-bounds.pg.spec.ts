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
import { COMMENT_CONTENT_MAX_BYTES } from './comment-content-budget.interceptor';
import { COMMENT_LIST_CONTENT_MAX_BYTES } from './comment-list-columns';
import { CommentResolutionModule } from './comment-resolution.module';

/**
 * The comment size cap and the comment list's per-row content bound, on real Postgres 18 through the production driver
 * stack: an oversized create or update is refused 413 with nothing written; the largest stored form a capped write
 * can take (jsonb's spacing plus expanded numbers) is always returned; a row stored before the cap and over the list
 * bound comes back with `content: null` and `contentOmitted: true`, its other columns intact. Self-skips without
 * AUTHZ_TEST_PG_URL.
 */
const d = requirePg('comment list bounds');

const SCHEMA = 'comment_list_bounds_pg_spec';
const PAGE = { id: uuid(52001), spaceId: uuid(52002), workspaceId: uuid(52003) };
const USER = { id: uuid(52004), name: 'Commenter' };
const RESOLVER = { id: uuid(52005), name: 'Resolver' };

const paragraph = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

/**
 * The worst stored expansion a capped write can reach: an array of zeros (jsonb writes `0, ` for the compact `0,`)
 * plus numbers at the number budget (212 × 1e308: six characters each compact, 309 expanded), filling the cap.
 */
function worstCapped(): unknown {
  const nums = new Array(212).fill(1e308);
  const shell = (zeros: number) => ({ type: 'doc', attrs: { nums, zeros: new Array(zeros).fill(0) } });
  const base = Buffer.byteLength(JSON.stringify(shell(0)));
  const zeros = Math.floor((COMMENT_CONTENT_MAX_BYTES - base + 1) / 2); // the first zero adds one byte, each next two
  const value = shell(zeros);
  expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(COMMENT_CONTENT_MAX_BYTES);
  expect(Buffer.byteLength(JSON.stringify(shell(zeros + 1)))).toBeGreaterThan(COMMENT_CONTENT_MAX_BYTES);
  return value;
}

d('comment list bounds on real Postgres', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: Kysely<any>;
  let repo: CommentRepo;
  let app: NestFastifyApplication;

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
    appPg = mkReadModelPg(SCHEMA, 2);
    db = mkReadModelDb(appPg);
    await pg`create table users (id uuid primary key, name varchar, avatar_url varchar)`;
    // Every column of the engine's `comments` table (the generated `Comments` type).
    await pg`
      create table comments (
        id uuid primary key default gen_random_uuid(), content jsonb, selection varchar, type varchar,
        creator_id uuid, page_id uuid not null, parent_comment_id uuid, workspace_id uuid not null, space_id uuid not null,
        resolved_at timestamptz, resolved_by_id uuid, last_edited_by_id uuid, created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(), edited_at timestamptz, deleted_at timestamptz
      )`;
    await pg`insert into users (id, name) values (${USER.id}, ${USER.name}), (${RESOLVER.id}, ${RESOLVER.name})`;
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
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ bodyLimit: 8 * 1024 * 1024 }),
      { logger: false },
    );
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
  const stored = async () => pg<{ id: string; t: string }[]>`select id, content::text as t from comments order by created_at`;
  const over = () => JSON.stringify(paragraph('x'.repeat(COMMENT_CONTENT_MAX_BYTES)));
  const list = (limit = 50, cursor?: string) => repo.findPageComments(PAGE.id, { limit, cursor } as never);

  /** A row written directly, as a row stored before the cap could be. */
  const insertLegacy = async (content: unknown, extra: Record<string, unknown> = {}) => {
    const [row] = await pg<{ id: string }[]>`
      insert into comments ${pg({
        content: content === null ? null : (pg.json(content as never) as never),
        page_id: PAGE.id,
        workspace_id: PAGE.workspaceId,
        space_id: PAGE.spaceId,
        creator_id: USER.id,
        ...extra,
      })}
      returning id`;
    return row.id;
  };

  it('create over the cap: 413 comment_too_large, exactly { message, code }, and no row', async () => {
    const res = await post('create', { content: over() });
    expect(res.statusCode).toBe(413);
    expect(JSON.parse(res.body)).toEqual({
      message: 'The comment is too long to save. Shorten it, or split it into several comments.',
      code: 'comment_too_large',
    });
    expect(await stored()).toHaveLength(0);
  });

  it('update over the cap: 413, the stored content is unchanged', async () => {
    const created = await post('create', { content: JSON.stringify(paragraph('hello')) });
    expect(created.statusCode).toBe(200);
    const id = JSON.parse(created.body).id as string;
    const before = await stored();
    const res = await post('update', { commentId: id, content: over() });
    expect(res.statusCode).toBe(413);
    expect(JSON.parse(res.body).code).toBe('comment_too_large');
    expect(await stored()).toEqual(before);
  });

  it('the worst stored expansion of a capped write is always returned, never flagged', async () => {
    const value = worstCapped();
    const res = await post('create', { content: JSON.stringify(value) });
    expect(res.statusCode).toBe(200);
    const [{ n }] = await pg<{ n: number }[]>`select octet_length(content::text) as n from comments`;
    expect(n).toBeGreaterThan(400 * 1024); // well past the cap as stored ...
    expect(n).toBeLessThanOrEqual(COMMENT_LIST_CONTENT_MAX_BYTES); // ... and still within the list bound
    const { items } = await list();
    expect(items).toHaveLength(1);
    expect(items[0].contentOmitted).toBe(false);
    expect(items[0].content).toEqual(value);
  });

  it('a stored row over the list bound: content null, contentOmitted true, every other column intact', async () => {
    const big = paragraph('y'.repeat(COMMENT_LIST_CONTENT_MAX_BYTES));
    const resolvedAt = new Date('2026-06-01T00:00:00.000Z');
    const legacyId = await insertLegacy(big, { resolved_by_id: RESOLVER.id, resolved_at: resolvedAt, selection: 'sel' });
    const normalId = await insertLegacy(paragraph('small'));
    const { items } = await list();
    const byId = new Map(items.map((r) => [r.id, r]));
    const legacy = byId.get(legacyId)!;
    expect(legacy.content).toBeNull();
    expect(legacy.contentOmitted).toBe(true);
    expect(legacy.selection).toBe('sel');
    expect(legacy.resolvedAt).toEqual(resolvedAt);
    expect(legacy).toMatchObject({
      pageId: PAGE.id,
      spaceId: PAGE.spaceId,
      workspaceId: PAGE.workspaceId,
      creator: { id: USER.id, name: USER.name, avatarUrl: null },
      resolvedBy: { id: RESOLVER.id, name: RESOLVER.name, avatarUrl: null },
    });
    const normal = byId.get(normalId)!;
    expect(normal.content).toEqual(paragraph('small'));
    expect(normal.contentOmitted).toBe(false);
  });

  it('a row exactly at the list bound is returned; one byte over is left out', async () => {
    const sized = (n: number) => {
      const base = paragraph('');
      // jsonb text of paragraph(text) = its text form, whose only variable part is the text.
      const overhead = `{"type": "doc", "content": [{"type": "paragraph", "content": [{"text": "", "type": "text"}]}]}`.length;
      return { value: paragraph('z'.repeat(n - overhead)), base };
    };
    const atId = await insertLegacy(sized(COMMENT_LIST_CONTENT_MAX_BYTES).value);
    const overId = await insertLegacy(sized(COMMENT_LIST_CONTENT_MAX_BYTES + 1).value);
    const sizes = await pg<{ id: string; n: number }[]>`select id, octet_length(content::text) as n from comments`;
    expect(Object.fromEntries(sizes.map((r) => [r.id, r.n]))).toEqual({
      [atId]: COMMENT_LIST_CONTENT_MAX_BYTES,
      [overId]: COMMENT_LIST_CONTENT_MAX_BYTES + 1,
    });
    const byId = new Map((await list()).items.map((r) => [r.id, r]));
    expect(byId.get(atId)!.contentOmitted).toBe(false);
    expect(byId.get(atId)!.content).not.toBeNull();
    expect(byId.get(overId)!.contentOmitted).toBe(true);
    expect(byId.get(overId)!.content).toBeNull();
  });

  it('normal rows: the same row as selectAll, plus contentOmitted false; a null content is not flagged', async () => {
    await insertLegacy(paragraph('one'), { selection: 's1', type: 'inline' });
    await insertLegacy(null);
    const all = await db.selectFrom('comments').selectAll().orderBy('id').execute();
    const { items } = await list();
    expect(items.map(({ creator, resolvedBy, ...rest }) => rest)).toEqual(all.map((r) => ({ ...r, contentOmitted: false })));
    expect(items.every((r) => r.creator?.id === USER.id && r.resolvedBy === null)).toBe(true);
  });

  it('cursor pagination is unchanged: every row once, in id order, oversized rows included', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      ids.push(await insertLegacy(i % 3 === 0 ? paragraph('w'.repeat(COMMENT_LIST_CONTENT_MAX_BYTES)) : paragraph(`c${i}`)));
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const res = await list(3, cursor);
      seen.push(...res.items.map((r) => r.id));
      for (const r of res.items) expect(r.contentOmitted).toBe(r.content === null);
      if (!res.meta.hasNextPage) break;
      cursor = res.meta.nextCursor!;
    }
    expect(seen).toEqual([...ids].sort());
  });
});
