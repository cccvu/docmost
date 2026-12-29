import type { KyselyDB } from '@docmost/db/types/kysely.types';
import { installJsonbRepairAtBoot } from './jsonb-number-repair.installer';

/**
 * #1493: the boot install of the jsonb repair's function and tables is fail-closed with a bounded retry, like the heal
 * image installer. A fake database whose install transaction fails `failures` times, then succeeds. The DDL itself runs
 * on real Postgres in jsonb-number-repair.pg.spec.ts.
 */
function fakeDb(failures: number) {
  let attempts = 0;
  const db = {
    transaction: () => ({
      execute: () => (++attempts <= failures ? Promise.reject(new Error('down')) : Promise.resolve()),
    }),
  };
  return { db: db as unknown as KyselyDB, attempts: () => attempts };
}
const logger = () => ({ log: jest.fn(), warn: jest.fn(), error: jest.fn() });

describe('installJsonbRepairAtBoot (#1493)', () => {
  it('always failing: retries up to maxAttempts, logs JSONB_REPAIR_INSTALL_FAILED once, and throws', async () => {
    const { db, attempts } = fakeDb(Infinity);
    const log = logger();
    await expect(installJsonbRepairAtBoot(db, log, 3, 0)).rejects.toThrow(/^jsonb repair install failed: down$/);
    expect(attempts()).toBe(3);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0][0]).toMatch(/^JSONB_REPAIR_INSTALL_FAILED after 3 attempts — refusing to boot: down$/);
    expect(log.log).not.toHaveBeenCalled();
  });

  it('failing twice, then succeeding: resolves on the third attempt', async () => {
    const { db, attempts } = fakeDb(2);
    const log = logger();
    await expect(installJsonbRepairAtBoot(db, log, 3, 0)).resolves.toBeUndefined();
    expect(attempts()).toBe(3);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.log).toHaveBeenCalledWith('ccc_jsonb_repair_backup and ccc_jsonb_null_exponent_numbers ensured on Docmost DB');
  });
});
