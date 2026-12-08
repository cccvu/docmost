import { QueueJob } from '../../integrations/queue/constants';
import { queueRolledBackImportAttachmentDeletion } from './import-rollback';

/**
 * CCC #716 I2 (review): a failed zip import's attachments are deleted only when the rollback is certain. A failure at
 * or after COMMIT may have committed, so it deletes nothing: a leak is recoverable, a committed page's lost
 * attachments are not.
 */
describe('queueRolledBackImportAttachmentDeletion (#716 I2)', () => {
  const setup = () => {
    const queue = { add: jest.fn(async () => undefined) };
    const logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
    return { queue, logger };
  };
  const ids = ['p-1', 'p-2', 'p-3'];

  it('a certain rollback (the callback threw before COMMIT) queues the deletion of every attempted page', async () => {
    const { queue, logger } = setup();
    await queueRolledBackImportAttachmentDeletion(
      queue as never,
      ids,
      { bodyFinished: false },
      logger,
    );
    expect(queue.add.mock.calls).toEqual(
      ids.map((id) => [
        QueueJob.DELETE_PAGE_ATTACHMENTS,
        { pageId: id },
        expect.objectContaining({ jobId: `delete-page-attachments-${id}` }),
      ]),
    );
    expect(logger.log).toHaveBeenCalledWith(
      expect.stringContaining(
        'IMPORT_ROLLBACK_CLEANUP outcome=rolled_back cleanup=queued pages=3',
      ),
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('wiki-v2 issue 1080: the rolled_back line never claims a transaction it may not have opened', async () => {
    // the same line follows a failure while converting, before any transaction began (wiki-v2 #1051)
    const { queue, logger } = setup();
    await queueRolledBackImportAttachmentDeletion(queue as never, ids, { bodyFinished: false }, logger);
    expect(logger.log).toHaveBeenCalledTimes(1);
    const line = String(logger.log.mock.calls[0][0]);
    expect(line).toMatch(/^IMPORT_ROLLBACK_CLEANUP outcome=rolled_back cleanup=queued pages=3: /);
    expect(line).not.toContain("the import's transaction rolled back before COMMIT");
    expect(line).toBe(
      'IMPORT_ROLLBACK_CLEANUP outcome=rolled_back cleanup=queued pages=3: the import failed before COMMIT (any transaction it opened rolled back); the attachments it uploaded are queued for deletion',
    );
  });

  it('an unknown outcome (the failure came at or after COMMIT) queues nothing and says so', async () => {
    const { queue, logger } = setup();
    await queueRolledBackImportAttachmentDeletion(
      queue as never,
      ids,
      { bodyFinished: true },
      logger,
    );
    expect(queue.add).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'IMPORT_ROLLBACK_CLEANUP outcome=unknown cleanup=skipped pages=3',
      ),
    );
  });

  it('nothing attempted: nothing queued, nothing logged', async () => {
    const { queue, logger } = setup();
    await queueRolledBackImportAttachmentDeletion(
      queue as never,
      [],
      { bodyFinished: false },
      logger,
    );
    expect(queue.add).not.toHaveBeenCalled();
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
