import { join } from 'path';
import { ExecutionContext, HttpException } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { lastValueFrom, of } from 'rxjs';

// CommentResolutionModule imports the collab gateway and module, whose runtime requires pull in the collab WebSocket
// stack. Stub them, as inline-comment-quiesce.interceptor.spec.ts does.
jest.mock('../../collaboration/collaboration.gateway', () => ({
  CollaborationGateway: class CollaborationGateway {},
}));
jest.mock('../../collaboration/collaboration.module', () => ({ CollaborationModule: class CollaborationModule {} }));

import { scanRoutes } from '../route-guard/static-route-scan';
import { ContentTooComplexException } from '../../editor-compat/content-parse/content-parse.service';
import { STORE_SAFE_MAX_DEPTH } from '../page-write/store-safe-json';
import { CommentResolutionModule } from './comment-resolution.module';
import {
  COMMENT_CONTENT_ROUTES,
  CommentContentBudgetInterceptor,
  isNestedDeeperThan,
} from './comment-content-budget.interceptor';

/**
 * #1493: a comment's content over the jsonb number budget, or nested deeper than the store-safe bound, is refused 422
 * `content_too_complex` before the handler (so before the row insert); everything else goes through untouched.
 */
const ctx = (controller: string, handler: string, body: unknown): ExecutionContext =>
  ({
    getType: () => 'http',
    getClass: () => ({ name: controller }),
    getHandler: () => ({ name: handler }),
    switchToHttp: () => ({ getRequest: () => ({ body }) }),
  }) as never;

const build = () => {
  const interceptor = new CommentContentBudgetInterceptor();
  const handler = jest.fn(() => of('row written'));
  const call = (controller: string, handlerName: string, body: unknown) =>
    lastValueFrom(interceptor.intercept(ctx(controller, handlerName, body), { handle: handler }));
  return { call, handler };
};

const doc = (attrs: Record<string, unknown>) =>
  JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', attrs, content: [{ type: 'text', text: '1e+21' }] }] });
const nest = (levels: number): unknown => {
  let v: unknown = 'leaf';
  for (let i = 0; i < levels; i++) v = { c: [v] };
  return v;
};
/** 213 × 1e308: 65,817 characters of expanded number text, past the 65,536 budget. */
const OVER = doc({ n: new Array(213).fill(1e308) });

describe('#1493 CommentContentBudgetInterceptor', () => {
  it.each(['create', 'update'])('CommentController.%s: content over the number budget is a 422, the handler never runs', async (h) => {
    const t = build();
    const err = await t.call('CommentController', h, { pageId: 'p', content: OVER }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect((err as HttpException).getStatus()).toBe(422);
    expect((err as HttpException).getResponse()).toMatchObject({ code: 'content_too_complex', reason: 'number_budget' });
    expect(t.handler).not.toHaveBeenCalled();
  });

  it.each(['create', 'update'])('CommentController.%s: content nested deeper than 512 is a 422', async (h) => {
    const t = build();
    // nest(256) puts its leaf at depth 512; one more level puts it at 514.
    const err = await t.call('CommentController', h, { content: JSON.stringify(nest(257)) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect((err as HttpException).getResponse()).not.toHaveProperty('reason');
    expect(t.handler).not.toHaveBeenCalled();
    await expect(t.call('CommentController', h, { content: JSON.stringify(nest(256)) })).resolves.toBe('row written');
  });

  it('a 100k-deep content is refused without overflowing the stack', async () => {
    const t = build();
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    await expect(t.call('CommentController', 'create', { content: deep })).rejects.toBeInstanceOf(ContentTooComplexException);
  });

  it('legitimate scientific numbers, exactly at the budget, and strings that look like exponents go through', async () => {
    const t = build();
    await expect(t.call('CommentController', 'create', { content: doc({ n: 6.02e23, m: 1e-7 }) })).resolves.toBe('row written');
    const atBudget = doc({ n: [...new Array(212).fill(1e308), 1e27] }); // exactly 65,536
    await expect(t.call('CommentController', 'update', { content: atBudget })).resolves.toBe('row written');
    await expect(t.call('CommentController', 'create', { content: doc({ s: new Array(2000).fill('1e+308') }) })).resolves.toBe(
      'row written',
    );
  });

  it.each([
    ['not JSON', '{not json'],
    ['not a string', { type: 'doc' }],
    ['absent', undefined],
  ])('content that is %s passes through to the DTO', async (_n, content) => {
    const t = build();
    await expect(t.call('CommentController', 'create', { content })).resolves.toBe('row written');
  });

  it('any other route is untouched, however large its content', async () => {
    const t = build();
    await expect(t.call('PageController', 'create', { content: OVER })).resolves.toBe('row written');
    await expect(t.call('CommentController', 'delete', { content: OVER })).resolves.toBe('row written');
    expect(t.handler).toHaveBeenCalledTimes(2);
  });

  it('isNestedDeeperThan: depth counts from the root at 0, scalars and empty containers included', () => {
    expect(isNestedDeeperThan(1, 0)).toBe(false);
    expect(isNestedDeeperThan([], 0)).toBe(false);
    expect(isNestedDeeperThan([1], 0)).toBe(true);
    expect(isNestedDeeperThan([[[]]], 2)).toBe(false);
    expect(isNestedDeeperThan([[[]]], 1)).toBe(true);
    expect(isNestedDeeperThan({ a: { b: null } }, 1)).toBe(true);
    expect(STORE_SAFE_MAX_DEPTH).toBe(512);
  });

  it('its keys name the real upstream routes: exactly the routes that create or update a comment', () => {
    const routes = scanRoutes(join(__dirname, '..', '..'));
    expect(routes.length).toBeGreaterThanOrEqual(80); // a meaningful scan
    const writers = routes
      .filter((r) => /commentService\.(create|update)\s*\(/.test(r.handlerText))
      .map((r) => `${r.controller}.${r.handler}`)
      .sort();
    expect(writers).toEqual([...COMMENT_CONTENT_ROUTES].sort());
    const paths = COMMENT_CONTENT_ROUTES.map((k) => routes.find((r) => `${r.controller}.${r.handler}` === k)?.httpPath);
    expect(paths).toEqual(['/api/comments/create', '/api/comments/update']);
  });

  it('is registered as an APP_INTERCEPTOR by CommentResolutionModule (mounted at the app root)', () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, CommentResolutionModule) as unknown[];
    expect(providers).toContainEqual({ provide: APP_INTERCEPTOR, useClass: CommentContentBudgetInterceptor });
  });
});
