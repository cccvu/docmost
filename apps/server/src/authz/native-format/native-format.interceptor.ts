import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { mergeMap, Observable, throwError } from 'rxjs';
import {
  ContentParseBusyException,
  ContentTooComplexException,
  ConversionBudgetExhaustedException,
  serializePageContent,
} from '../../editor-compat/content-parse/content-parse.service';
import { serializeQueue } from '../../editor-compat/export/export-conversion';
import { AUTHZ_MODE, AuthzMode } from '../mode/authz-mode';

/**
 * CCC request control — NOT upstream Docmost code (#716).
 *
 * The native page routes answer a non-json `format` by converting the WHOLE page back to HTML or Markdown on the
 * engine's event loop (`jsonToHtml`, and for Markdown Turndown on a jsdom window: ~1 s per MiB on a laptop, ~2.5 s
 * on Graviton, a DOM per call), after the read or the write. That is unthrottled and reachable by any session that
 * can view a page (`/api/pages/info`), so in remote mode it is refused before the handler: 400, "use /v1". Nothing
 * legitimate sends it there: the SPA never does, and the platform reads and writes HTML/Markdown through its own
 * routes (the conversion worker, `conditional-update`, the keyed create, which answers canonical JSON).
 *
 * Refused in remote mode, per route:
 *   - `PageController.getPage` (`/api/pages/info`) and `PageController.update` (`/api/pages/update`): any `format`
 *     other than `json` (absent is json). The update's echo converts the updated page whatever the body changed.
 *   - `PageController.create` (`/api/pages/create`): a non-json `format` WITH content. A create with no content makes
 *     an empty page, whose echo costs nothing, and the platform may still send `format` on one.
 * The body is raw here (interceptors run before `ValidationPipe`); a `format` that is not a string is refused too
 * (fail closed: the pipe would refuse it anyway).
 *
 * Native (standalone) mode (#1625): a `getPage` with `format` `markdown` (any case: the DTO lower-cases it) runs
 * through the conversion worker instead, with its deadline, as a single-page export does (`serializeQueue`): the
 * body's `format` becomes `json` before the handler (pipes run after interceptors), and the handler's page content is
 * serialized on the way out. The worker's refusals keep their status, code and Retry-After, worded for a read: 422
 * `content_too_complex` (past the deadline or the output cap), 503 `engine_busy` (no turn in time, or the converter
 * stopped), 429
 * `conversion_budget_exhausted`; anything else, or a body this cannot read, is a 500. Never the JSON, never part of
 * the Markdown. Every other native `format` (html, and the create and update echoes) keeps upstream's behaviour.
 *
 * Registered from AuthzModule (NativeFormatModule), like ExportAdmissionModule, so no upstream file changes; its
 * interceptors run inside AppModule's access audit, which records the 400. Like every fork APP_INTERCEPTOR it runs
 * OUTSIDE main.ts's `TransformHttpResponseInterceptor`, so the read's body here is `{ data, success, status }`
 * (`native-format.read-pipeline.spec.ts`).
 */
export const NATIVE_FORMAT_ROUTES = Object.freeze({
  'PageController.getPage': 'always',
  'PageController.update': 'always',
  'PageController.create': 'with-content',
} as const);

type Body = { format?: unknown; content?: unknown } | undefined;

/** Whether this native route's body asks the engine to convert a page on its event loop. */
export function refusesNativeFormat(route: string, body: Body): boolean {
  const rule = (NATIVE_FORMAT_ROUTES as Record<string, 'always' | 'with-content'>)[route];
  if (!rule) return false;
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : undefined;
  const format = b?.format;
  if (format === undefined || format === null || format === 'json') return false;
  if (rule === 'with-content') return Boolean(b?.content);
  return true;
}

export class NativeFormatRefusedException extends BadRequestException {
  constructor() {
    super({
      message:
        'This engine answers page content as JSON only. Read or write HTML and Markdown through /v1 (the platform API).',
      code: 'use_v1',
    });
  }
}

/** The native-mode read whose Markdown is built in the conversion worker (#1625). */
export const NATIVE_MARKDOWN_READ_ROUTE = 'PageController.getPage';

/** Whether a native read body asks for Markdown: `format` as the DTO's `toLowerCase` transform will see it. */
export function asksMarkdownRead(body: Body): boolean {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : undefined;
  return typeof b?.format === 'string' && b.format.toLowerCase() === 'markdown';
}

export const MARKDOWN_READ_TOO_COMPLEX =
  'The page is too large or complex to convert to Markdown within the time and size limits, so it was not returned. ' +
  'Read it as JSON or HTML.';
export const MARKDOWN_READ_BUSY =
  'the wiki engine could not convert this page to Markdown, so it was not returned — retry shortly; if it happens ' +
  'again, the page may be too large or complex to convert: read it as JSON or HTML';
export const MARKDOWN_READ_FAILED = 'The page could not be converted to Markdown, so it was not returned.';

type WrappedPage = { data: { content?: unknown; [field: string]: unknown }; [field: string]: unknown };

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

@Injectable()
export class NativeFormatInterceptor implements NestInterceptor {
  private readonly log = new Logger('NativeFormat');

  constructor(@Inject(AUTHZ_MODE) private readonly mode: AuthzMode) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    if (this.mode !== 'remote') return this.nativeMarkdownRead(context, next);
    const route = `${context.getClass().name}.${context.getHandler().name}`;
    if (!(route in NATIVE_FORMAT_ROUTES)) return next.handle();
    const req = context.switchToHttp().getRequest<{ body?: Body; user?: { user?: { id?: string } } }>();
    let refuse: boolean;
    try {
      refuse = refusesNativeFormat(route, req.body);
    } catch {
      refuse = true; // fail closed
    }
    if (!refuse) return next.handle();
    this.log.warn(`NATIVE_FORMAT_REFUSED route=${route} principal=${req.user?.user?.id ?? '-'}: answered 400 use_v1`);
    return throwError(() => new NativeFormatRefusedException());
  }

  /** Native mode: the bounded Markdown read (see the doc above); every other request untouched. */
  private nativeMarkdownRead(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (`${context.getClass().name}.${context.getHandler().name}` !== NATIVE_MARKDOWN_READ_ROUTE) return next.handle();
    const req = context.switchToHttp().getRequest<{ body?: Body; user?: { user?: { id?: string } } }>();
    if (!asksMarkdownRead(req.body)) return next.handle();
    const userId = req.user?.user?.id;
    if (typeof userId !== 'string' || !userId) {
      // Fail closed: the route's guard always sets the user; a read with none would convert outside every budget.
      this.log.error('NATIVE_MARKDOWN_READ_NO_ACTOR: answered 500');
      return throwError(() => new InternalServerErrorException(MARKDOWN_READ_FAILED));
    }
    (req.body as { format: string }).format = 'json';
    return next.handle().pipe(mergeMap((body) => this.toMarkdown(body, userId)));
  }

  private async toMarkdown(body: unknown, userId: string): Promise<unknown> {
    if (!isPlainObject(body) || !isPlainObject(body.data)) throw this.failed('body is not { data: page }');
    const page = body as WrappedPage;
    const content = page.data.content;
    if (content === null || content === undefined) return body; // upstream converts only a page with content
    if (!isPlainObject(content)) throw this.failed('content is not a document');
    let markdown: unknown;
    try {
      markdown = await serializePageContent(content, 'markdown', serializeQueue(userId));
    } catch (err) {
      if (err instanceof ContentTooComplexException) throw new ContentTooComplexException(MARKDOWN_READ_TOO_COMPLEX);
      if (err instanceof ContentParseBusyException) throw new ContentParseBusyException(MARKDOWN_READ_BUSY, err.retryAfterSeconds);
      if (err instanceof ConversionBudgetExhaustedException) throw err;
      throw this.failed(`conversion failed (${(err as Error)?.constructor?.name ?? typeof err})`);
    }
    if (typeof markdown !== 'string') throw this.failed('conversion returned no text');
    return { ...page, data: { ...page.data, content: markdown } };
  }

  private failed(why: string): InternalServerErrorException {
    // No content in the log: only why.
    this.log.error(`NATIVE_MARKDOWN_READ_FAILED (${why}): answered 500`);
    return new InternalServerErrorException(MARKDOWN_READ_FAILED);
  }
}
