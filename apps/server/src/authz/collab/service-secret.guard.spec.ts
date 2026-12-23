import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { CollabServiceSecretGuard } from './service-secret.guard';

/**
 * CCC authorization test — NOT upstream Docmost code.
 *
 * A blank or whitespace-only configured secret is "not configured" (503), as in `ServiceAuthGuard` (#272, #1307):
 * otherwise a caller presenting the same whitespace would pass. The full header matrix is in
 * collab-disconnect.controller.spec.ts.
 */
const ctx = (headers: Record<string, unknown>) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers }) }) }) as any;

describe('CollabServiceSecretGuard: a blank configured secret is unconfigured', () => {
  const saved = process.env.PLATFORM_AUTHZ_SERVICE_SECRET;
  afterEach(() => {
    if (saved === undefined) delete process.env.PLATFORM_AUTHZ_SERVICE_SECRET;
    else process.env.PLATFORM_AUTHZ_SERVICE_SECRET = saved;
  });

  it.each(['', ' ', '                ', '\t\n  '])('secret %j: 503 even for a caller presenting the same value', (blank) => {
    process.env.PLATFORM_AUTHZ_SERVICE_SECRET = blank;
    const guard = new CollabServiceSecretGuard();
    expect(() => guard.canActivate(ctx({ 'x-authz-service-secret': blank }))).toThrow(ServiceUnavailableException);
  });

  it('control: a real secret admits its holder and refuses another value', () => {
    process.env.PLATFORM_AUTHZ_SERVICE_SECRET = ' padded-secret-0123456789 ';
    const guard = new CollabServiceSecretGuard();
    expect(guard.canActivate(ctx({ 'x-authz-service-secret': ' padded-secret-0123456789 ' }))).toBe(true);
    expect(() => guard.canActivate(ctx({ 'x-authz-service-secret': '                ' }))).toThrow(UnauthorizedException);
  });
});
