import { ExecutionContext, HttpException, PayloadTooLargeException } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';

// The interceptor module imports nothing from the collab stack, but keep the stubs its sibling spec uses so the import
// graph stays the same if that changes.
jest.mock('../../collaboration/collaboration.gateway', () => ({ CollaborationGateway: class CollaborationGateway {} }));
jest.mock('../../collaboration/collaboration.module', () => ({ CollaborationModule: class CollaborationModule {} }));

import { ContentTooComplexException } from '../../editor-compat/content-parse/content-parse.service';
import {
  COMMENT_CONTENT_MAX_BYTES,
  CommentContentBudgetInterceptor,
  CommentTooLargeException,
} from './comment-content-budget.interceptor';

/**
 * The comment size cap: content whose compact JSON is over `COMMENT_CONTENT_MAX_BYTES` (UTF-8 bytes) is refused
 * 413 `comment_too_large` before the handler; the depth refusal comes first and the number budget after it.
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
  const call = (h: string, content: unknown) =>
    lastValueFrom(interceptor.intercept(ctx('CommentController', h, { pageId: 'p', content }), { handle: handler }));
  return { call, handler };
};

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

/** A comment document whose compact JSON is exactly `n` bytes, its text made of `unit` (1, 2, 3 or 4 bytes each). */
function docOfBytes(n: number, unit = 'a'): string {
  const shell = (text: string) =>
    JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
  const base = bytes(shell(''));
  const u = bytes(unit);
  const units = Math.floor((n - base) / u);
  const pad = 'a'.repeat(n - base - units * u);
  const out = shell(unit.repeat(units) + pad);
  expect(bytes(out)).toBe(n);
  return out;
}

describe('comment content size cap', () => {
  it('is 256 KiB', () => {
    expect(COMMENT_CONTENT_MAX_BYTES).toBe(262_144);
  });

  it.each(['create', 'update'])('CommentController.%s: exactly the cap goes through; one byte more is a 413', async (h) => {
    const t = build();
    await expect(t.call(h, docOfBytes(COMMENT_CONTENT_MAX_BYTES))).resolves.toBe('row written');
    const err = await t.call(h, docOfBytes(COMMENT_CONTENT_MAX_BYTES + 1)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommentTooLargeException);
    expect(err).toBeInstanceOf(PayloadTooLargeException);
    expect((err as HttpException).getStatus()).toBe(413);
    expect((err as HttpException).getResponse()).toEqual({ message: expect.any(String), code: 'comment_too_large' });
    expect(t.handler).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['2-byte', 'é'],
    ['3-byte', '€'],
    ['4-byte', '😀'],
  ])('counts UTF-8 bytes, not characters (%s characters)', async (_n, unit) => {
    const t = build();
    const at = docOfBytes(COMMENT_CONTENT_MAX_BYTES, unit);
    expect(at.length).toBeLessThan(COMMENT_CONTENT_MAX_BYTES); // under the cap in UTF-16 units, at it in bytes
    await expect(t.call('create', at)).resolves.toBe('row written');
    await expect(t.call('create', docOfBytes(COMMENT_CONTENT_MAX_BYTES + 1, unit))).rejects.toBeInstanceOf(CommentTooLargeException);
  });

  it('measures the compact JSON: whitespace in the submitted string does not count', async () => {
    const t = build();
    const compact = docOfBytes(COMMENT_CONTENT_MAX_BYTES);
    const spaced = JSON.stringify(JSON.parse(compact), null, 8);
    expect(bytes(spaced)).toBeGreaterThan(COMMENT_CONTENT_MAX_BYTES);
    await expect(t.call('update', spaced)).resolves.toBe('row written');
  });

  it('measures escapes as JSON writes them (a control character is six bytes)', async () => {
    const t = build();
    const shell = JSON.stringify({ type: 'doc', content: [{ type: 'text', text: '' }] });
    const n = Math.ceil((COMMENT_CONTENT_MAX_BYTES - bytes(shell)) / 6) + 1;
    const content = JSON.stringify({ type: 'doc', content: [{ type: 'text', text: '\u0001'.repeat(n) }] });
    expect(n).toBeLessThan(COMMENT_CONTENT_MAX_BYTES / 2);
    await expect(t.call('create', content)).rejects.toBeInstanceOf(CommentTooLargeException);
  });

  it('depth is refused first: content both too deep and too large is a 422 content_too_complex', async () => {
    const t = build();
    const deep = '['.repeat(600) + JSON.stringify('a'.repeat(COMMENT_CONTENT_MAX_BYTES)) + ']'.repeat(600);
    const err = await t.call('create', deep).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect((err as HttpException).getStatus()).toBe(422);
  });

  it('size before the number budget: content over both is a 413', async () => {
    const t = build();
    const nums = new Array(213).fill(1e308); // past the number budget
    const text = 'a'.repeat(COMMENT_CONTENT_MAX_BYTES);
    const both = JSON.stringify({ type: 'doc', attrs: { nums }, content: [{ type: 'text', text }] });
    await expect(t.call('update', both)).rejects.toBeInstanceOf(CommentTooLargeException);
    const numbersOnly = JSON.stringify({ type: 'doc', attrs: { nums } });
    const err = await t.call('update', numbersOnly).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect((err as HttpException).getResponse()).toMatchObject({ reason: 'number_budget' });
  });

  it('other routes are untouched, however large the content', async () => {
    const interceptor = new CommentContentBudgetInterceptor();
    const handler = jest.fn(() => of('ok'));
    const big = docOfBytes(COMMENT_CONTENT_MAX_BYTES + 10);
    await expect(
      lastValueFrom(interceptor.intercept(ctx('PageController', 'create', { content: big }), { handle: handler })),
    ).resolves.toBe('ok');
  });
});
