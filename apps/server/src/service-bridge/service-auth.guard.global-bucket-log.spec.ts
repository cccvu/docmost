import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RATE_PRINCIPAL_HEADER, rateLimitsFor, ServiceAuthGuard } from './service-auth.guard';
import { TokenBucketRateLimiter } from './service-rate-limit';
import { ServiceScope } from './service-scope';

/**
 * CCC service-bridge test: a refusal of the scope-wide bucket is the only `SERVICE_BRIDGE_RATE_LIMITED` line that
 * contains `global` (a stable log contract), so no other bucket's line may contain it.
 */
describe('ServiceAuthGuard global-bucket refusal log', () => {
  const SECRET = 'test-service-secret-0123456789ab';
  const SCOPE = ServiceScope.PagesImportRead;
  const orig = process.env.PLATFORM_AUTHZ_SERVICE_SECRET;
  let warn: jest.SpyInstance;
  let guard: ServiceAuthGuard;

  beforeEach(() => {
    process.env.PLATFORM_AUTHZ_SERVICE_SECRET = SECRET;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    guard = new ServiceAuthGuard({ getAllAndOverride: () => SCOPE } as unknown as Reflector);
    // a frozen clock: no bucket refills during the test
    (guard as unknown as { limiter: TokenBucketRateLimiter }).limiter = new TokenBucketRateLimiter(() => 1_000);
  });
  afterEach(() => {
    warn.mockRestore();
  });
  afterAll(() => {
    if (orig === undefined) delete process.env.PLATFORM_AUTHZ_SERVICE_SECRET;
    else process.env.PLATFORM_AUTHZ_SERVICE_SECRET = orig;
  });

  const principal = (i: number) => `user:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  const call = (i: number) =>
    guard.canActivate({
      switchToHttp: () => ({
        getRequest: () => ({
          headers: { 'x-authz-service-secret': SECRET, [RATE_PRINCIPAL_HEADER]: principal(i) },
        }),
        getResponse: () => ({ header: () => undefined }),
      }),
      getHandler: () => () => undefined,
      getClass: () => class {},
    } as never);
  const lines = () => warn.mock.calls.map((c) => String(c[0]));

  it('a refusal on the global bucket logs exactly the scope and bucket=global', () => {
    const limits = rateLimitsFor(SCOPE);
    const principals = Math.ceil(limits.global / limits.principal);
    for (let i = 0; i < limits.global; i++) call(i % principals);
    expect(lines()).toEqual([]);
    expect(() => call(principals)).toThrow('service rate limit exceeded');
    expect(lines()).toEqual([`SERVICE_BRIDGE_RATE_LIMITED scope=${SCOPE} bucket=global`]);
  });

  it('a refusal on a principal bucket never contains the word global', () => {
    for (let i = 0; i < rateLimitsFor(SCOPE).principal; i++) call(1);
    expect(() => call(1)).toThrow('service rate limit exceeded');
    expect(lines()).toEqual([`SERVICE_BRIDGE_RATE_LIMITED scope=${SCOPE} bucket=principal`]);
    expect(lines()[0]).not.toContain('global');
  });

  it('no scope name contains "global"', () => {
    const scopes: string[] = Object.values(ServiceScope);
    expect(scopes.length).toBeGreaterThan(0);
    expect(scopes.filter((s) => /global/i.test(s))).toEqual([]);
  });
});
