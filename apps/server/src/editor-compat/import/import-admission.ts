/**
 * wiki-v2 #1035 — how many zip imports may be queued or running at once. Fork-owned; used by import.service.ts
 * `importZip` (UPSTREAM_MODIFICATIONS §147) and by the import upload admission (authz/request-controls/
 * import-admission.interceptor.ts).
 *
 * Imports run on the engine's file-task worker in FIFO order, `IMPORT_WORKER_CONCURRENCY` (2, #1094) at a time, so a
 * user who queued many archives would make every other import in the workspace wait behind them, and their archives
 * would sit in storage meanwhile. With these caps (and two slots) one slow account holds at most one slot, and other
 * users' imports keep moving. An active import is an
 * `import` file task that is still `processing` and was created in the last 24 hours (the window is only a backstop:
 * a stalled or refused import is marked failed, and a job that cannot be queued now marks its task failed too).
 *
 * At most ONE active import per user and TEN per workspace. `importZip` decides it twice:
 *   - `assertImportQueueRoom`, a plain count BEFORE the upload is streamed, so a refused request spends no upload bytes
 *     or storage. Within one process it is race-free for one user, because the upload admission holds that user's
 *     slot until the handler (and so the insert) has finished.
 *   - `insertWithinImportQueue`, the decision: the count and the task row's INSERT in one short transaction under a
 *     per-workspace advisory lock, after the stream. It covers two engine processes (a rolling deploy) and the
 *     workspace limit. A refusal there deletes the archive just stored.
 *
 * Refusals are 429 with `Retry-After` (the import admission interceptor sets it from `retryAfterSeconds`), worded with
 * the limit. A lock or statement timeout is a 503 `engine_busy` (nothing was inserted).
 */
import { HttpException, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import { sql } from 'kysely';
import type { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { FileTaskStatus, FileTaskType } from '../../integrations/import/utils/file.utils';

export const IMPORT_QUEUE = Object.freeze({
  perUser: 1,
  perWorkspace: 10,
  /** An import task still `processing` after this long no longer counts (a backstop for a row nothing will finish). */
  activeWindowHours: 24,
  retryAfterSeconds: 60,
});

/**
 * The first int4 of the per-workspace import lock `pg_advisory_xact_lock(IMPORT_QUEUE_LOCK_CLASS, hashtext(workspaceId))`.
 * The issue number twice, like the fork's other lock classes (485485, 616616, …), so it collides with none of them.
 */
export const IMPORT_QUEUE_LOCK_CLASS = 10351035;

/** Bounds on the locked count + insert: it holds the lock for two short statements. */
const LOCK_TIMEOUT = '5s';
const STATEMENT_TIMEOUT = '10s';
/** lock_not_available (lock_timeout), deadlock_detected, query_canceled (statement_timeout): busy, retry. */
const BUSY_SQLSTATES: ReadonlySet<string> = new Set(['55P03', '40P01', '57014']);

export type ImportQueueScope = 'user' | 'workspace';

const MESSAGES: Record<ImportQueueScope, { message: string; code: string }> = {
  user: {
    message: 'You already have an import in progress. Wait for it to finish before starting another.',
    code: 'import_in_progress',
  },
  workspace: {
    message: `The workspace already has ${IMPORT_QUEUE.perWorkspace} imports queued or running. Wait for one to finish before starting another.`,
    code: 'import_queue_full',
  },
};

/** 429: the user (or the workspace) already has as many imports queued or running as allowed. Nothing was stored. */
export class ImportQueueLimitException extends HttpException {
  readonly retryAfterSeconds = IMPORT_QUEUE.retryAfterSeconds;

  constructor(readonly scope: ImportQueueScope) {
    super(MESSAGES[scope], HttpStatus.TOO_MANY_REQUESTS);
  }
}

export interface ActiveImports {
  /** The user's active imports in the workspace. */
  user: number;
  /** All active imports in the workspace. */
  workspace: number;
}

export interface ImportQueueKey {
  userId: string;
  workspaceId: string;
}

/** The refusal for these counts, or null when one more import fits. The user's own limit is named first. */
export function importQueueRefusal(active: ActiveImports): ImportQueueLimitException | null {
  if (active.user >= IMPORT_QUEUE.perUser) return new ImportQueueLimitException('user');
  if (active.workspace >= IMPORT_QUEUE.perWorkspace) return new ImportQueueLimitException('workspace');
  return null;
}

/** Count the workspace's active imports, and the user's among them. */
export async function countActiveImports(
  db: KyselyDB | KyselyTransaction,
  { userId, workspaceId }: ImportQueueKey,
): Promise<ActiveImports> {
  const row = await db
    .selectFrom('fileTasks')
    .select((eb) => [
      eb.fn.countAll<string>().as('workspace'),
      eb.fn.countAll<string>().filterWhere('creatorId', '=', userId).as('user'),
    ])
    .where('workspaceId', '=', workspaceId)
    .where('type', '=', FileTaskType.Import)
    .where('status', '=', FileTaskStatus.Processing)
    .where('createdAt', '>', sql<Date>`now() - make_interval(hours => ${IMPORT_QUEUE.activeWindowHours})`)
    .executeTakeFirst();
  return { user: Number(row?.user ?? 0), workspace: Number(row?.workspace ?? 0) };
}

/** The cheap pre-check before the upload is streamed: throws the 429 when no import would fit. */
export async function assertImportQueueRoom(db: KyselyDB, key: ImportQueueKey): Promise<void> {
  const refusal = importQueueRefusal(await countActiveImports(db, key));
  if (refusal) throw refusal;
}

/**
 * The decision: run `insert` (the task row's INSERT) only if one more import fits, counting and inserting in one
 * transaction under the workspace's import lock, so two concurrent requests (in any engine process) cannot both pass.
 * Throws the 429 when it does not fit, a 503 `engine_busy` when the lock or a statement times out.
 */
export async function insertWithinImportQueue<T>(
  db: KyselyDB,
  key: ImportQueueKey,
  insert: (trx: KyselyTransaction) => Promise<T>,
): Promise<T> {
  try {
    return await db.transaction().execute(async (trx) => {
      await sql`SET LOCAL lock_timeout = ${sql.lit(LOCK_TIMEOUT)}`.execute(trx);
      await sql`SET LOCAL statement_timeout = ${sql.lit(STATEMENT_TIMEOUT)}`.execute(trx);
      await sql`select pg_advisory_xact_lock(${sql.lit(IMPORT_QUEUE_LOCK_CLASS)}, hashtext(${key.workspaceId}::text))`.execute(
        trx,
      );
      const refusal = importQueueRefusal(await countActiveImports(trx, key));
      if (refusal) throw refusal;
      return insert(trx);
    });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && BUSY_SQLSTATES.has(code)) {
      throw new ServiceUnavailableException({
        message: 'The server is busy; the import was not started. Try again shortly.',
        code: 'engine_busy',
      });
    }
    throw err;
  }
}
