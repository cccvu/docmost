import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * Verifies the platform's shared service secret (`x-authz-service-secret`) on the inbound east-west
 * `/api/collab/*` routes (revalidate, force-disconnect-user, flush, quiesce) and the collab process's
 * `GET /collab/stats` (#80) — the same secret convention the fork's HttpAuthzClient presents outbound.
 * Fails closed if the secret is unconfigured; a blank or whitespace-only value counts as unconfigured, as in
 * `ServiceAuthGuard` (#272), so it can never be matched as a credential.
 */
@Injectable()
export class CollabServiceSecretGuard implements CanActivate {
  private readonly secret = (() => {
    const raw = process.env.PLATFORM_AUTHZ_SERVICE_SECRET ?? '';
    return raw.trim().length > 0 ? raw : '';
  })();

  canActivate(context: ExecutionContext): boolean {
    if (!this.secret) throw new ServiceUnavailableException('service secret not configured');
    const req = context.switchToHttp().getRequest();
    const provided = req.headers?.['x-authz-service-secret'];
    if (typeof provided !== 'string' || !this.equals(provided, this.secret)) {
      throw new UnauthorizedException('invalid service secret');
    }
    return true;
  }

  private equals(a: string, b: string): boolean {
    const ab = Buffer.from(a);
    const bb = Buffer.from(b);
    return ab.length === bb.length && timingSafeEqual(ab, bb);
  }
}
