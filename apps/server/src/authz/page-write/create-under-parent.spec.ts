import { ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { bindCreateEffectsPort, insertUnderLockedParent } from './create-under-parent';

/**
 * Unit: how a create under a parent answers a failed transaction of its own (#1369). A raw busy SQLSTATE becomes the
 * retryable 503 `engine_busy` with exactly one `PAGE_CREATE_BUSY` line; an already-coded 503 and any other error pass
 * through unchanged and unlogged; a caller transaction (the keyed create) is never mapped or logged here. The real
 * lock wait on Postgres is `create-under-parent.pg.spec.ts`.
 */
const PARENT = { parentPageId: 'parent', spaceId: 'space', workspaceId: 'ws' };

/** A db whose own transaction rejects with `err` before running anything. */
const failingDb = (err: unknown) => ({ transaction: () => ({ execute: () => Promise.reject(err) }) }) as never;

describe('insertUnderLockedParent — busy answers of its own transaction', () => {
  let warn: jest.SpyInstance;
  beforeAll(() =>
    bindCreateEffectsPort({
      mode: 'native',
      settleRestricted: async () => 'pending',
      audit: () => undefined,
      settleOpen: async () => undefined,
    }),
  );
  afterAll(() => bindCreateEffectsPort(undefined));
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());
  const lines = () => warn.mock.calls.map((c) => String(c[0]));
  const outcome = (db: never, callerTrx?: never) =>
    insertUnderLockedParent(db, callerTrx, PARENT, async () => ({ id: 'p', creatorId: null })).then(
      () => 'ok' as const,
      (e) => e as unknown,
    );

  it.each(['55P03', '40P01', '57014'])('a raw busy SQLSTATE (%s) → 503 engine_busy, one PAGE_CREATE_BUSY line', async (code) => {
    const out = await outcome(failingDb(Object.assign(new Error('busy'), { code })));
    expect(out).toBeInstanceOf(ServiceUnavailableException);
    expect((out as ServiceUnavailableException).getResponse()).toMatchObject({ code: 'engine_busy' });
    expect(lines()).toEqual([`PAGE_CREATE_BUSY code=${code}: answered 503 engine_busy`]);
  });

  it('an already-coded 503 passes through as the same object, unlogged', async () => {
    const coded = new ServiceUnavailableException({ message: 'the resource is busy; retry shortly', code: 'engine_busy' });
    expect(await outcome(failingDb(coded))).toBe(coded);
    expect(lines()).toEqual([]);
  });

  it('a non-busy error (a refusal, a driver fault) passes through unchanged, unlogged', async () => {
    const refusal = new ConflictException({ code: 'restricted_section_needs_grant' });
    const fault = Object.assign(new Error('boom'), { code: 'XX000' });
    expect(await outcome(failingDb(refusal))).toBe(refusal);
    expect(await outcome(failingDb(fault))).toBe(fault);
    expect(lines()).toEqual([]);
  });

  it('a caller transaction: its busy error reaches the caller raw (the caller maps and logs it), unlogged here', async () => {
    const busy = Object.assign(new Error('busy'), { code: '55P03' });
    // The parent read (`selectFrom('pages')…forShare().executeTakeFirst()`) hits the busy error in the caller's trx.
    const chain: Record<string, unknown> = new Proxy(
      {},
      { get: (_t, key) => (key === 'executeTakeFirst' ? () => Promise.reject(busy) : () => chain) },
    );
    const trx = { selectFrom: () => chain } as never;
    const out = await outcome(failingDb(new Error('the own transaction must not open')), trx);
    expect(out).toBe(busy);
    expect(lines()).toEqual([]);
  });
});
