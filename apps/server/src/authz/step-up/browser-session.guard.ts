import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { UserSessionRepo } from '@docmost/db/repos/session/user-session.repo';
import { stepUpRequired } from './remote-step-up.interceptor';
import { parseSessionMintKind } from './session-freshness';

type AuthedRequest = FastifyRequest & {
  user?: { user?: { id?: string }; workspace?: { id?: string } };
  raw: FastifyRequest['raw'] & { sessionId?: unknown };
};

/**
 * CCC authorization integration — NOT upstream Docmost code (wiki-v2 #1180).
 *
 * Answers a route only for a session minted for a person's browser: the request's OWN `user_sessions` row
 * (`req.raw.sessionId`, set by `jwt.strategy`) must record `mintKind: 'browser'` (`session-freshness.ts`). A `relay`
 * session, one with no kind (minted before the kind existed, or by a native login), a missing, revoked or foreign
 * row, or no session id is `403 step_up_required`: fail closed, and the SPA's confirm flow re-mints a browser
 * session. Mode-independent: a native session carries no kind, so it is refused too.
 *
 * Apply it per handler AFTER `JwtAuthGuard` (`@UseGuards(JwtAuthGuard)` on the class, or earlier in the same list).
 * `browser-session.fitness.spec.ts` pins exactly which routes carry it.
 */
@Injectable()
export class BrowserSessionGuard implements CanActivate {
  constructor(private readonly sessions: UserSessionRepo) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const sessionId = req.raw?.sessionId;
    const userId = req.user?.user?.id;
    const workspaceId = req.user?.workspace?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0 || !userId || !workspaceId) throw stepUpRequired();
    const row = await this.sessions.findActiveById(sessionId);
    if (!row || row.userId !== userId || row.workspaceId !== workspaceId) throw stepUpRequired();
    if (parseSessionMintKind(row.metadata) !== 'browser') throw stepUpRequired();
    return true;
  }
}
