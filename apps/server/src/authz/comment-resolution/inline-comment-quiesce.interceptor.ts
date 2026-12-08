import { BadRequestException, CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, throwError } from 'rxjs';
import { CollaborationGateway } from '../../collaboration/collaboration.gateway';
import { CollabQuiescedException } from '../collab-ingress/collab-quiesce';
import { isRelativePositionJSON } from '../collab-ingress/relative-position';

/** The upstream route whose inline variant this checks (`Controller.handler`). */
export const INLINE_COMMENT_CREATE_ROUTE = 'CommentController.create';

/**
 * CCC authorization integration — NOT upstream Docmost code (wiki-v2 #919, F7; #1002).
 *
 * Two checks on a comment create that carries a `yjsSelection` (an inline comment, whose highlight is a mark written
 * into the live document), both BEFORE the handler, so before its row insert:
 *
 * #1002: its `anchor` and `head` must be RelativePosition JSON y-tiptap can decode (relative-position.ts in
 * collab-ingress, the rule the collab guard holds awareness cursors to), or the request is a 400 and nothing is
 * written. The mark resolves both on the live document, where any root name but `default` would add that root to it.
 * The editor sends `getRelativeSelection` output, which always passes. Checked in every state, ahead of the quiesce:
 * a permanent answer outranks a retryable one.
 *
 * #919: while collab is quiesced (authz/collab-ingress/collab-quiesce.ts), such a create is refused 503. Upstream's
 * `CommentService.create` inserts the row first and then writes the mark through the collab document, catching every
 * failure of that write: during a quiesce the mark is refused (no direct write while draining), so the reader would
 * get a 200 with a comment and no highlight, and a 503 after the insert would break "503 = nothing changed" (a retry
 * would duplicate the comment). A page-level comment (no selection) writes no mark and passes; outside a quiesce a
 * well-formed selection goes through.
 *
 * An APP_INTERCEPTOR registered by CommentResolutionModule (which imports CollaborationModule for the gateway), so the
 * upstream controller and service stay untouched. It runs after the route's guards (a caller that is not signed in
 * still gets its 401) and reads the raw body, so a `yjsSelection` the DTO would reject is refused too (fail closed).
 * Matched by `Controller.handler`; inline-comment-quiesce.interceptor.spec.ts pins that key to the real route.
 */
@Injectable()
export class InlineCommentQuiesceInterceptor implements NestInterceptor {
  constructor(private readonly gateway: CollaborationGateway) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    if (`${context.getClass().name}.${context.getHandler().name}` !== INLINE_COMMENT_CREATE_ROUTE) return next.handle();
    const body = context.switchToHttp().getRequest<{ body?: { yjsSelection?: unknown } }>().body;
    const selection = body?.yjsSelection;
    if (!selection) return next.handle();
    if (!isSelectionJSON(selection)) return throwError(() => new BadRequestException('Invalid yjsSelection'));
    if (!this.gateway.isQuiesced()) return next.handle();
    return throwError(() => new CollabQuiescedException());
  }
}

/** A `yjsSelection` object whose `anchor` and `head` are both RelativePosition JSON (#1002). */
function isSelectionJSON(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const { anchor, head } = v as { anchor?: unknown; head?: unknown };
  return isRelativePositionJSON(anchor) && isRelativePositionJSON(head);
}
