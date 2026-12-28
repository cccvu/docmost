import {
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  type ExecutionContext,
} from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lastValueFrom, of, throwError } from 'rxjs';
import { jsonToHtml, jsonToMarkdown } from '../../collaboration/collaboration.util';
import {
  CONTENT_PARSE_LIMITS,
  ContentParseBusyException,
  ContentParsePool,
  ContentTooComplexException,
  ConversionBudgetExhaustedException,
  type ContentParseLimits,
} from '../../editor-compat/content-parse/content-parse.service';
import { fixtureSpawner, NO_SPARE_NO_BREAKERS } from '../../editor-compat/content-parse/content-parse.testkit';
import { serializeForExport } from '../../editor-compat/content-parse/content-parse.worker';
import {
  asksMarkdownRead,
  MARKDOWN_READ_BUSY,
  MARKDOWN_READ_FAILED,
  MARKDOWN_READ_TOO_COMPLEX,
  NativeFormatInterceptor,
  NativeFormatRefusedException,
} from './native-format.interceptor';

/**
 * #1625 — native mode reads `format=markdown` through the conversion worker, with its deadline, and fails closed.
 * NOT upstream Docmost code. The Nest pipeline order (wrapper inside, pipes after) is native-format.read-pipeline.spec.ts.
 */

const mockSerialize = jest.fn();
jest.mock('../../editor-compat/content-parse/content-parse.service', () => ({
  ...jest.requireActual('../../editor-compat/content-parse/content-parse.service'),
  serializePageContent: (...args: unknown[]) => mockSerialize(...args),
}));

const DOC = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }] };
const wrapped = (...content: unknown[]) => ({
  data: { id: 'p1', title: 'Title', content: content.length ? content[0] : DOC, permissions: { canEdit: true, hasRestriction: false } },
  success: true,
  status: 200,
});

const ctx = (route: string, req: Record<string, unknown>): ExecutionContext => {
  const [cls, handler] = route.split('.');
  return {
    getType: () => 'http',
    getClass: () => ({ name: cls }),
    getHandler: () => ({ name: handler }),
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
};

/** Runs the interceptor; the handler records the `format` it saw and answers `answer`. */
async function run(
  mode: 'native' | 'remote',
  body: Record<string, unknown>,
  { route = 'PageController.getPage', answer = wrapped() as unknown, userId = 'u1', refuse = undefined as unknown } = {},
) {
  const req = { body, user: userId ? { user: { id: userId } } : undefined };
  const seen: unknown[] = [];
  const handle = jest.fn(() => {
    seen.push(body.format);
    return refuse ? throwError(() => refuse) : of(answer);
  });
  try {
    const out = await lastValueFrom(new NativeFormatInterceptor(mode).intercept(ctx(route, req), { handle }));
    return { out, seen, handled: handle.mock.calls.length };
  } catch (err) {
    return { err: err as HttpException, seen, handled: handle.mock.calls.length };
  }
}

beforeEach(() => {
  mockSerialize.mockReset();
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('native Markdown read (#1625)', () => {
  it('asks for the page as JSON, then serializes its content in the worker with the single-page export queue', async () => {
    mockSerialize.mockResolvedValue('hi\n');
    const r = await run('native', { pageId: 'p1', format: 'markdown' });
    expect(r.seen).toEqual(['json']);
    expect(r.out).toEqual({ ...wrapped(), data: { ...wrapped().data, content: 'hi\n' } });
    expect(mockSerialize).toHaveBeenCalledTimes(1);
    expect(mockSerialize).toHaveBeenCalledWith(DOC, 'markdown', {
      principal: 'user:u1',
      waitMs: CONTENT_PARSE_LIMITS.waitMs,
      budgetKey: 'user:u1:export',
    });
  });

  it('matches `format` as the DTO will see it (lower-cased), so no case slips through to the upstream echo', async () => {
    mockSerialize.mockResolvedValue('md');
    for (const format of ['Markdown', 'MARKDOWN']) {
      const r = await run('native', { pageId: 'p1', format });
      expect(r.seen).toEqual(['json']);
      expect((r.out as { data: { content: unknown } }).data.content).toBe('md');
    }
    expect(asksMarkdownRead({ format: ' markdown' })).toBe(false); // the DTO's IsIn refuses it: never converted
    expect(asksMarkdownRead({ format: ['markdown'] })).toBe(false);
    expect(asksMarkdownRead(undefined)).toBe(false);
  });

  it.each([
    ['html', { pageId: 'p1', format: 'html' }],
    ['json', { pageId: 'p1', format: 'json' }],
    ['absent', { pageId: 'p1' }],
  ])('format %s: upstream untouched (same body object, no conversion)', async (_name, body) => {
    const answer = wrapped();
    const r = await run('native', { ...body }, { answer });
    expect(r.out).toBe(answer);
    expect(r.seen).toEqual([(body as { format?: string }).format]);
    expect(mockSerialize).not.toHaveBeenCalled();
  });

  it.each(['PageController.update', 'PageController.create', 'PageController.getPageHistory'])(
    'native %s with format markdown: untouched',
    async (route) => {
      const answer = wrapped();
      const r = await run('native', { pageId: 'p1', content: '# x', format: 'markdown' }, { route, answer });
      expect(r.out).toBe(answer);
      expect(r.seen).toEqual(['markdown']);
      expect(mockSerialize).not.toHaveBeenCalled();
    },
  );

  it('remote mode is unchanged: refused 400 use_v1 before the handler', async () => {
    const r = await run('remote', { pageId: 'p1', format: 'markdown' });
    expect(r.handled).toBe(0);
    expect(r.err).toBeInstanceOf(NativeFormatRefusedException);
    expect(mockSerialize).not.toHaveBeenCalled();
  });

  it.each([
    ['403', new ForbiddenException()],
    ['404', new NotFoundException('Page not found')],
  ])('the handler refuses (%s, its view check): the same error passes through, nothing converted', async (_name, refusal) => {
    mockSerialize.mockResolvedValue('md');
    const r = await run('native', { pageId: 'p1', format: 'markdown' }, { refuse: refusal });
    expect(r.err).toBe(refusal);
    expect(r.out).toBeUndefined();
    expect(r.seen).toEqual(['json']);
    expect(mockSerialize).not.toHaveBeenCalled();
  });

  it('a page with no content passes as upstream answers it (nothing to convert)', async () => {
    for (const content of [null, undefined]) {
      const answer = wrapped(content);
      expect((await run('native', { pageId: 'p1', format: 'markdown' }, { answer })).out).toBe(answer);
    }
    expect(mockSerialize).not.toHaveBeenCalled();
  });
});

describe('native Markdown read refusals (#1625)', () => {
  const refused = async (err: unknown) => {
    mockSerialize.mockRejectedValue(err);
    const r = await run('native', { pageId: 'p1', format: 'markdown' });
    expect(r.out).toBeUndefined(); // never a body: not the JSON, not part of the Markdown
    return r.err as HttpException;
  };

  it('past the worker bounds (its deadline, heap or output cap): 422 content_too_complex, worded for a read', async () => {
    const err = await refused(new ContentTooComplexException());
    expect(err).toBeInstanceOf(ContentTooComplexException);
    expect(err.getStatus()).toBe(422);
    expect(err.getResponse()).toEqual({ message: MARKDOWN_READ_TOO_COMPLEX, code: 'content_too_complex' });
  });

  it('no worker turn in time: 503 engine_busy, worded for a read, keeping its own Retry-After', async () => {
    for (const retryAfter of [undefined, 7]) {
      const err = await refused(new ContentParseBusyException(undefined, retryAfter));
      expect(err).toBeInstanceOf(ContentParseBusyException);
      expect(err.getStatus()).toBe(503);
      expect(err.getResponse()).toEqual({ message: MARKDOWN_READ_BUSY, code: 'engine_busy' });
      expect((err as ContentParseBusyException).retryAfterSeconds).toBe(retryAfter);
    }
  });

  it('budget spent: the 429 passes through as is', async () => {
    const budget = new ConversionBudgetExhaustedException(12);
    expect(await refused(budget)).toBe(budget);
  });

  it.each([
    ['a stored page that does not serialize', new InternalServerErrorException('The page could not be converted for export.')],
    ['anything else', new TypeError('boom')],
  ])('%s: 500, read-worded', async (_name, thrown) => {
    const err = await refused(thrown);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect(err.getResponse()).toMatchObject({ message: MARKDOWN_READ_FAILED });
  });

  it.each([
    ['a bare page (no wrapper)', wrapped().data],
    ['a string', 'x'],
    ['data an array', { data: [], success: true }],
    ['content a string', wrapped('already text')],
    ['content an array', wrapped([DOC])],
  ])('an unexpected body (%s): 500, never the body', async (_name, answer) => {
    const r = await run('native', { pageId: 'p1', format: 'markdown' }, { answer });
    expect(r.out).toBeUndefined();
    expect(r.err).toBeInstanceOf(InternalServerErrorException);
    expect(mockSerialize).not.toHaveBeenCalled();
  });

  it('the worker returning no text: 500', async () => {
    mockSerialize.mockResolvedValue(undefined);
    const r = await run('native', { pageId: 'p1', format: 'markdown' });
    expect(r.err).toBeInstanceOf(InternalServerErrorException);
  });

  it('no user on the request: 500 before the handler (no conversion outside every budget)', async () => {
    const r = await run('native', { pageId: 'p1', format: 'markdown' }, { userId: '' });
    expect(r.handled).toBe(0);
    expect(r.err).toBeInstanceOf(InternalServerErrorException);
  });
});

describe('a timed-out read is an explicit error (the real pool, a converter that never answers) (#1625)', () => {
  const LIMITS: ContentParseLimits = {
    ...CONTENT_PARSE_LIMITS,
    ...NO_SPARE_NO_BREAKERS,
    deadlineMs: 300,
    startupMs: 10_000,
    budgetCapacityMs: 1e9,
    budgetRefillMsPerMinute: 1e9,
  };
  const pool = new ContentParsePool(LIMITS, fixtureSpawner().spawn);
  afterAll(() => pool.close());

  it('the worker deadline kills the conversion: 422 content_too_complex, read-worded, no body', async () => {
    mockSerialize.mockImplementation((json, format, queue) => pool.serialize(json, format, queue));
    const started = performance.now();
    const r = await run('native', { pageId: 'p1', format: 'markdown' }, { answer: wrapped({ script: 'sleep:20000' }) });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(r.out).toBeUndefined();
    expect(r.err).toBeInstanceOf(ContentTooComplexException);
    expect(r.err?.getResponse()).toEqual({ message: MARKDOWN_READ_TOO_COMPLEX, code: 'content_too_complex' });
  }, 30_000);
});

describe('parity with the upstream echo it replaces (#1625)', () => {
  const doc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Head' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'a ' },
          { type: 'text', text: 'bold', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' link', marks: [{ type: 'link', attrs: { href: 'https://e.org/x' } }] },
        ],
      },
      {
        type: 'table',
        content: [1, 2].map(() => ({
          type: 'tableRow',
          content: [1, 2].map(() => ({
            type: 'tableCell',
            attrs: { colwidth: [120] },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'c' }] }],
          })),
        })),
      },
      { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'i' }] }] }] },
    ],
  };

  it('the worker’s serialization is the controller’s jsonToMarkdown (the colgroup strip is a no-op)', () => {
    expect(jsonToHtml(doc)).toMatch(/<colgroup/);
    expect(serializeForExport(doc, 'markdown', CONTENT_PARSE_LIMITS.maxChars)).toBe(jsonToMarkdown(doc));
  });

  it('the one difference is the output cap: past it the worker refuses (422) where upstream answered', () => {
    const md = jsonToMarkdown(doc);
    expect(serializeForExport(doc, 'markdown', jsonToHtml(doc).length)).toBe(md);
    expect(serializeForExport(doc, 'markdown', md.length - 1)).toBeNull();
  });

  it('upstream getPage answers a json read with the page row’s content, which this serializes', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'core', 'page', 'page.controller.ts'), 'utf8');
    const getPage = src.slice(src.indexOf('async getPage('), src.indexOf("@Post('labels')"));
    expect(getPage).toMatch(/includeContent: true/);
    expect(getPage).toMatch(/dto\.format === 'markdown'\s*\?\s*jsonToMarkdown\(page\.content\)/);
    expect(getPage).toMatch(/return \{ \.\.\.page, permissions \};\s*\}/);
  });
});
