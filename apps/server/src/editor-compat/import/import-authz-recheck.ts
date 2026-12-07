/**
 * CCC integration — NOT upstream Docmost code (wiki-v2 #1051, seam #176).
 *
 * The zip import checked the importer's right to create pages in the space only when the archive was submitted
 * (`ImportController`: `SpaceAbilityFactory.createForUser` + Edit on Page). The import then ran for minutes, so a
 * member removed, demoted or deactivated meanwhile still had every page committed. The import now re-checks the SAME
 * decision twice (seam #176):
 *   - before its insert transaction (fail fast, before any insert work), and
 *   - inside that transaction, immediately before COMMIT.
 * In remote mode the decision is the PDP's (`PdpSpaceMemberRepo`, at the platform's freshness watermark), so a
 * revocation already confirmed by settle is refused. A revocation committed WHILE the insert transaction is open is
 * not: the authz change feed withholds it behind this transaction's own xid until COMMIT, so the PDP cannot have it
 * yet. The window that remains is therefore the insert phase (seconds; about 9 s for 40k pages), no longer the whole
 * import. A deactivated or deleted importer is refused regardless (the user row is read inside the transaction). A decision the PDP cannot answer is its retryable 503
 * (`authzUnavailable`), which fails the import closed: the transaction rolls back and the task's message says to retry.
 * Both checks only narrow: neither can let an import through that the submit-time check would have refused.
 *
 * A deactivated or deleted importer is refused as well (a user row the workspace no longer serves).
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ModuleRef } from '@nestjs/core';
import type { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import type { User } from '@docmost/db/types/entity.types';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { SpaceCaslAction, SpaceCaslSubject } from '../../core/casl/interfaces/space-ability.type';

/** The refusal's message, shown on the failed task as `Import failed: <message>`. */
export const IMPORTER_REFUSED_MESSAGE =
  'the importing user can no longer create pages in this space; nothing was imported';

export interface ImportAuthzSubject {
  creatorId: string;
  spaceId: string;
  workspaceId: string;
}

/**
 * Throws `ForbiddenException` unless the importer is still an active user of the workspace who may create pages in the
 * space; rethrows a decision failure (a 503 from the PDP) as is. `db` is the import's transaction for the in-transaction
 * check.
 */
export async function assertImporterMayStillImport(
  moduleRef: Pick<ModuleRef, 'get'>,
  db: KyselyDB | KyselyTransaction,
  task: ImportAuthzSubject,
): Promise<void> {
  const user = await db
    .selectFrom('users')
    .select(['id', 'deactivatedAt', 'deletedAt'])
    .where('id', '=', task.creatorId)
    .where('workspaceId', '=', task.workspaceId)
    .executeTakeFirst();
  if (!user || user.deactivatedAt || user.deletedAt) throw new ForbiddenException(IMPORTER_REFUSED_MESSAGE);

  const spaceAbility = moduleRef.get(SpaceAbilityFactory, { strict: false });
  let ability: Awaited<ReturnType<SpaceAbilityFactory['createForUser']>>;
  try {
    ability = await spaceAbility.createForUser({ id: task.creatorId } as User, task.spaceId);
  } catch (err) {
    // `createForUser` answers 404 when the user holds no role in the space: refused, never "not found"
    if (err instanceof NotFoundException) throw new ForbiddenException(IMPORTER_REFUSED_MESSAGE);
    throw err;
  }
  if (ability.cannot(SpaceCaslAction.Edit, SpaceCaslSubject.Page)) throw new ForbiddenException(IMPORTER_REFUSED_MESSAGE);
}
