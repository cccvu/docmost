import { CallHandler, ExecutionContext, Injectable, NestInterceptor, PayloadTooLargeException } from '@nestjs/common';
import { Observable, throwError } from 'rxjs';
import { ContentTooComplexException } from '../../editor-compat/content-parse/content-parse.service';
import { isOverJsonbNumberBudget } from '../page-write/jsonb-number-budget';
import { STORE_SAFE_MAX_DEPTH } from '../page-write/store-safe-json';

/** The upstream routes whose `content` (a JSON string, stored as jsonb) this checks (`Controller.handler`). */
export const COMMENT_CONTENT_ROUTES: readonly string[] = ['CommentController.create', 'CommentController.update'];

/**
 * The most a comment's content may take, in bytes of its compact JSON (UTF-8). It bounds what one comment adds to
 * every comment-list response; the largest comment the platform API builds stays under it.
 */
export const COMMENT_CONTENT_MAX_BYTES = 256 * 1024;

/** 413 `comment_too_large`: the comment's content is over `COMMENT_CONTENT_MAX_BYTES`; nothing was written. */
export class CommentTooLargeException extends PayloadTooLargeException {
  constructor() {
    super({ message: 'The comment is too long to save. Shorten it, or split it into several comments.', code: 'comment_too_large' });
  }
}

const MESSAGE = 'The comment is too large or complex to store, so it was not saved.';
const NUMBER_MESSAGE = 'The comment holds too many very large or very small numbers to store, so it was not saved.';

/** True when some value of `root` sits deeper than `max` (the root is depth 0). Iterative: no stack to overflow. */
export function isNestedDeeperThan(root: unknown, max: number): boolean {
  const stack: Array<[unknown, number]> = [[root, 0]];
  while (stack.length) {
    const [v, depth] = stack.pop()!;
    if (depth > max) return true;
    if (v === null || typeof v !== 'object') continue;
    for (const child of Array.isArray(v) ? v : Object.values(v)) stack.push([child, depth + 1]);
  }
  return false;
}

/**
 * CCC integration — NOT upstream Docmost code (#1493).
 *
 * A comment's `content` is stored as jsonb, which reads numbers back in full decimal (`jsonb-number-budget.ts`), and
 * upstream bounds it only by the request body size. So on comment create and update, BEFORE the handler, content over
 * the number budget, or nested deeper than `STORE_SAFE_MAX_DEPTH`, is refused 422 `content_too_complex` and nothing
 * is written; the number refusal carries `reason: 'number_budget'`. Content whose compact JSON is over
 * `COMMENT_CONTENT_MAX_BYTES` is refused 413 `comment_too_large`. The checks run in that order: depth, size, numbers.
 * Content that is not a JSON string passes through to the DTO, which refuses it as today.
 *
 * An APP_INTERCEPTOR registered by CommentResolutionModule, so the upstream controller and service stay untouched; it
 * reads the raw body (interceptors run before pipes). Matched by `Controller.handler`;
 * comment-content-budget.interceptor.spec.ts pins the keys to the real routes.
 */
@Injectable()
export class CommentContentBudgetInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    if (!COMMENT_CONTENT_ROUTES.includes(`${context.getClass().name}.${context.getHandler().name}`)) return next.handle();
    const content = context.switchToHttp().getRequest<{ body?: { content?: unknown } }>().body?.content;
    if (typeof content !== 'string') return next.handle();
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return next.handle();
    }
    if (isNestedDeeperThan(parsed, STORE_SAFE_MAX_DEPTH)) return throwError(() => new ContentTooComplexException(MESSAGE));
    if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > COMMENT_CONTENT_MAX_BYTES) {
      return throwError(() => new CommentTooLargeException());
    }
    if (isOverJsonbNumberBudget(parsed)) return throwError(() => new ContentTooComplexException(NUMBER_MESSAGE, 'number_budget'));
    return next.handle();
  }
}
