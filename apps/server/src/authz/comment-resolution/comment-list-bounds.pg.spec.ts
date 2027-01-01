import * as postgres from 'postgres';
import { CamelCasePlugin, Kysely, KyselyPlugin } from 'kysely';
import { defaultEncodeCursor } from '@docmost/db/pagination/cursor-pagination';
import { PostgresJSDialect } from 'kysely-postgres-js';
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
import {
  COMMENT_LIST_CONTENT_BUDGET_BYTES,
  COMMENT_LIST_CONTENT_MAX_BYTES,
  applyCommentContent,
  readCommentContent,
} from './comment-list-content';
import { CommentResolutionModule } from './comment-resolution.module';

/**
 * The comment size cap and the comment list's content bounds, on real Postgres 18 through the production driver
 * stack: an oversized create or update is refused 413 with nothing written; the largest stored form a capped write
 * can take (jsonb's spacing plus expanded numbers) is always returned; a row stored before the cap and over the per-row
 * bound comes back with `content: null` and `contentOmitted: true`, its other columns intact; the content is read for
 * the returned rows only, and a comment deleted between the two reads is dropped; a forward page ends at the response
 * budget with `nextCursor` after the last row kept, so walking it returns every comment once, each response within the
 * budget, and a backward page flags instead. Self-skips without AUTHZ_TEST_PG_URL.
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
  let rawPg: postgres.Sql;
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
    rawPg = mkReadModelPg(SCHEMA, 1, { types: {} }); // postgres.js's own parsers: int8 reads as a string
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
    await rawPg?.end({ timeout: 5 });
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
  const list = (limit = 50, cursor?: string, beforeCursor?: string) =>
    repo.findPageComments(PAGE.id, { limit, cursor, beforeCursor } as never);
  const storedSize = async () => {
    const rows = await pg<{ id: string; n: number }[]>`select id, octet_length(content::text) as n from comments`;
    return new Map(rows.map((r) => [r.id, r.n]));
  };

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

  it('a multi-page walk returns every comment once, in id order, each with its content', async () => {
    const want = new Map<string, unknown>();
    for (let i = 0; i < 8; i++) {
      const value = paragraph(`walk ${i}`);
      want.set(await insertLegacy(value), value);
    }
    const got: Array<[string, unknown]> = [];
    let cursor: string | undefined;
    let pages = 0;
    for (; pages < 10; pages++) {
      const res = await list(3, cursor);
      for (const r of res.items) {
        expect(r.contentOmitted).toBe(false);
        got.push([r.id, r.content]);
      }
      if (!res.meta.hasNextPage) break;
      cursor = res.meta.nextCursor!;
    }
    expect(pages).toBe(2);
    expect(got).toEqual([...want.keys()].sort().map((id) => [id, want.get(id)]));
  });

  /**
   * A repo on the same connections whose statements are logged, and whose first statement's result (the paginated
   * read) runs `afterList` before the content read starts.
   */
  const observedRepo = (afterList: () => Promise<void> = async () => {}) => {
    const statements: Array<readonly unknown[]> = [];
    let n = 0;
    const hook: KyselyPlugin = {
      transformQuery: (args) => args.node,
      transformResult: async (args) => {
        if (n++ === 0) await afterList();
        return args.result;
      },
    };
    const observed = new Kysely<any>({
      dialect: new PostgresJSDialect({ postgres: appPg }),
      plugins: [new CamelCasePlugin(), hook],
      log: (e) => {
        if (e.level === 'query') statements.push(e.query.parameters);
      },
    });
    return { repo: new CommentRepo(observed as never), statements };
  };

  it('the content read covers only the returned rows, on this page', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await insertLegacy(paragraph(`r${i}`)));
    await insertLegacy(paragraph('other page'), { page_id: uuid(52099) });
    const sorted = [...ids].sort();
    const { repo: observed, statements } = observedRepo();
    const { items } = await observed.findPageComments(PAGE.id, { limit: 2 } as never);
    expect(items.map((r) => r.id)).toEqual(sorted.slice(0, 2));
    expect(statements).toHaveLength(2);
    expect(statements[1]).toEqual([COMMENT_LIST_CONTENT_BUDGET_BYTES, COMMENT_LIST_CONTENT_MAX_BYTES, COMMENT_LIST_CONTENT_MAX_BYTES, sorted.slice(0, 2), PAGE.id]);
  });

  it('a comment deleted between the two reads is dropped; the rest keep their order and content', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await insertLegacy(paragraph(`d${i}`)));
    const sorted = [...ids].sort();
    const { repo: observed, statements } = observedRepo(async () => {
      await pg`delete from comments where id = ${sorted[1]}`;
    });
    const res = await observed.findPageComments(PAGE.id, { limit: 50 } as never);
    expect(statements).toHaveLength(2);
    // The deleted row was listed by the first read.
    expect(statements[1]).toEqual([COMMENT_LIST_CONTENT_BUDGET_BYTES, COMMENT_LIST_CONTENT_MAX_BYTES, COMMENT_LIST_CONTENT_MAX_BYTES, sorted, PAGE.id]);
    expect(res.items.map((r) => [r.id, r.content])).toEqual([
      [sorted[0], paragraph(`d${ids.indexOf(sorted[0])}`)],
      [sorted[2], paragraph(`d${ids.indexOf(sorted[2])}`)],
    ]);
    expect(res.meta.hasNextPage).toBe(false);
  });
  /** Walks the list by `nextCursor`, checking each response's returned content against the budget. */
  const walk = async (limit: number) => {
    const stored = await storedSize();
    const pages: string[][] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 40; guard++) {
      const res = await list(limit, cursor);
      expect(res.items.length).toBeGreaterThan(0);
      const bytes = res.items.reduce((sum, r) => sum + (r.content === null ? 0 : stored.get(r.id)!), 0);
      expect(bytes).toBeLessThanOrEqual(COMMENT_LIST_CONTENT_BUDGET_BYTES);
      for (const r of res.items) expect(r.contentOmitted).toBe(stored.get(r.id)! > COMMENT_LIST_CONTENT_MAX_BYTES);
      pages.push(res.items.map((r) => r.id));
      if (!res.meta.hasNextPage) return pages;
      cursor = res.meta.nextCursor!;
    }
    throw new Error('the walk did not end');
  };

  it('20 comments near the write cap: the budget ends pages early; walking nextCursor returns each once, in id order', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push(await insertLegacy(paragraph(`${i}`.padEnd(COMMENT_CONTENT_MAX_BYTES - 200, 'n'))));
    const stored = await storedSize();
    for (const id of ids) expect(stored.get(id)!).toBeGreaterThan(COMMENT_CONTENT_MAX_BYTES - 200);
    const pages = await walk(50);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[0].length).toBe(Math.floor(COMMENT_LIST_CONTENT_BUDGET_BYTES / stored.get(ids[0])!)); // 16
    expect(pages.flat()).toEqual([...ids].sort());
    const first = await list(50);
    expect(first.meta.nextCursor).toBe(defaultEncodeCursor([['id', pages[0][pages[0].length - 1]]] as never));
  });

  it('rows over the per-row bound count nothing toward the budget; the walk still returns every comment once', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 24; i++) {
      const legacy = i % 4 === 1;
      const text = `${i}`.padEnd(legacy ? COMMENT_LIST_CONTENT_MAX_BYTES + 10 : COMMENT_CONTENT_MAX_BYTES, 'm');
      ids.push(await insertLegacy(paragraph(text), { id: uuid(52200 + i) })); // id order = insert order
    }
    const pages = await walk(50);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flat()).toEqual([...ids].sort());
    const stored = await storedSize();
    const counted = pages[0].filter((id) => stored.get(id)! <= COMMENT_LIST_CONTENT_MAX_BYTES).length;
    expect(counted).toBe(Math.floor(COMMENT_LIST_CONTENT_BUDGET_BYTES / COMMENT_CONTENT_MAX_BYTES) - 1); // 15 of ~256 KiB + 90 B
    expect(pages[0]).toEqual(ids.slice(0, 20)); // 15 counted rows and the 5 omitted ones among them
  });

  it('a backward page (beforeCursor only) is not cut: rows past the budget are flagged', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 18; i++) ids.push(await insertLegacy(paragraph(`${i}`.padEnd(COMMENT_CONTENT_MAX_BYTES, 'b'))));
    const sorted = [...ids].sort();
    const beforeCursor = defaultEncodeCursor([['id', sorted[17]]] as never);
    const res = await list(50, undefined, beforeCursor);
    expect(res.items.map((r) => r.id)).toEqual(sorted.slice(0, 17));
    const flags = res.items.map((r) => r.contentOmitted);
    expect(flags.slice(0, 15).every((f) => !f)).toBe(true);
    expect(flags.slice(15).every((f) => f)).toBe(true);
    expect(res.items.filter((r) => r.contentOmitted).every((r) => r.content === null)).toBe(true);
    expect(res.meta.hasNextPage).toBe(false);
  });

  it('readCommentContent: running totals in list order, omitted rows count 0, string totals', async () => {
    const a = await insertLegacy(paragraph('a'));
    const big = await insertLegacy(paragraph('z'.repeat(COMMENT_LIST_CONTENT_MAX_BYTES)));
    const b = await insertLegacy(paragraph('bb'));
    const stored = await storedSize();
    const order = [b, big, a]; // list order, not id order
    const rows = await readCommentContent(db as never, PAGE.id, order, stored.get(b)! + 1);
    expect(rows.map((r) => [r.id, r.found, r.omitted, Number(r.total), r.content === null])).toEqual([
      [b, true, false, stored.get(b)!, false],
      [big, true, true, stored.get(b)!, true],
      [a, true, false, stored.get(b)! + stored.get(a)!, true],
    ]);
    const raw = await readCommentContent(mkReadModelDb(rawPg) as never, PAGE.id, order, stored.get(b)! + 1);
    expect(typeof raw[0].total).toBe('string');
    const listed = { items: order.map((id) => ({ id })), meta: { limit: 20, hasNextPage: false, hasPrevPage: false, nextCursor: null, prevCursor: null } };
    const out = applyCommentContent(listed, raw, { budget: stored.get(b)! + 1, backward: false });
    expect(out.items.map((r) => [r.id, r.contentOmitted])).toEqual([
      [b, false],
      [big, true],
    ]);
    expect(out.meta.hasNextPage).toBe(true);
  });
});
