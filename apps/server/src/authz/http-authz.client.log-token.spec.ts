import { Logger } from '@nestjs/common';
import { FAILURE_LOG_THROTTLE_MS, HttpAuthzClient } from './http-authz.client';

/**
 * CCC authorization integration test (part of the fork's compatibility suite).
 * Every logged PDP call failure starts with a stable token that log-based alerting matches on.
 */
describe('HttpAuthzClient failure log token', () => {
  const TOKEN = 'AUTHZ_PDP_CALL_FAILED path=';
  const subject = { principalId: 'p1' };
  const items = [{ permission: 'view', resourceType: 'page', resourceId: 'x' }];
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  const fetchMock = jest.fn();
  let errorSpy: jest.SpyInstance;
  let client: HttpAuthzClient;
  const lines = () => errorSpy.mock.calls.map((c) => String(c[0]));

  beforeEach(() => {
    process.env.PLATFORM_AUTHZ_URL = 'http://platform.test';
    process.env.PLATFORM_AUTHZ_SERVICE_SECRET = 'sekret';
    (global as unknown as { fetch: jest.Mock }).fetch = fetchMock;
    fetchMock.mockReset();
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    client = new HttpAuthzClient();
  });
  afterEach(() => {
    errorSpy.mockRestore();
    jest.useRealTimers();
  });

  const branches: Array<[string, () => void, () => Promise<unknown>, string]> = [
    [
      'a non-2xx answer',
      () => fetchMock.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) }),
      () => client.check(subject, 'view', 'page', 'x'),
      '/authz/check -> HTTP 503',
    ],
    [
      'a transport error',
      () => fetchMock.mockRejectedValue(new Error('ECONNREFUSED')),
      () => client.check(subject, 'view', 'page', 'x'),
      '/authz/check failed: ECONNREFUSED',
    ],
    [
      'an unparseable 2xx body',
      () =>
        fetchMock.mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error('bad json');
          },
        }),
      () => client.check(subject, 'view', 'page', 'x'),
      '/authz/check failed: bad json',
    ],
    [
      'a 2xx non-object body',
      () => fetchMock.mockResolvedValue(ok(null)),
      () => client.check(subject, 'view', 'page', 'x'),
      '/authz/check -> 2xx with a non-object body',
    ],
    [
      'a malformed results envelope',
      () => fetchMock.mockResolvedValue(ok({ results: [] })),
      () => client.tryCheckBulk(subject, items),
      '/authz/check-bulk -> malformed results envelope',
    ],
    [
      'a non-boolean result element',
      () => fetchMock.mockResolvedValue(ok({ results: ['yes'] })),
      () => client.tryCheckBulk(subject, items),
      '/authz/check-bulk -> non-boolean result element',
    ],
    [
      'malformed filter-resources ids',
      () => fetchMock.mockResolvedValue(ok({ ids: 'a' })),
      () => client.tryFilterResources(subject, 'view', 'page', ['a']),
      '/authz/filter-resources -> malformed ids',
    ],
    [
      'malformed lookup-resources ids',
      () => fetchMock.mockResolvedValue(ok({ ids: [1] })),
      () => client.tryLookupResources(subject, 'view', 'page'),
      '/authz/lookup-resources -> malformed ids',
    ],
    [
      'malformed filter-subjects subjects',
      () => fetchMock.mockResolvedValue(ok({ subjects: [{}] })),
      () => client.tryFilterSubjects('view', 'page', 'x', ['u1']),
      '/authz/filter-subjects -> malformed subjects',
    ],
  ];

  it.each(branches)('%s logs one line that starts with the token', async (_label, arrange, act, rest) => {
    arrange();
    await act();
    expect(lines()).toEqual([`${TOKEN}${rest}`]);
  });

  it('writes one line per path per window, then carries the suppressed count', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    fetchMock.mockRejectedValue(new Error('down'));
    for (let i = 0; i < 4; i++) await client.check(subject, 'view', 'page', 'x');
    await client.tryLookupResources(subject, 'view', 'page');
    expect(lines()).toEqual([`${TOKEN}/authz/check failed: down`, `${TOKEN}/authz/lookup-resources failed: down`]);

    jest.setSystemTime(1_000_000 + FAILURE_LOG_THROTTLE_MS);
    await client.check(subject, 'view', 'page', 'x');
    expect(lines()[2]).toBe(`${TOKEN}/authz/check failed: down (+3 more failures suppressed)`);
  });
});
