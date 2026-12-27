import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { Kysely, sql } from 'kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { AUTHZ_MODE, AuthzMode } from '../mode/authz-mode';
import {
  ddlVersion,
  installVersioned,
  isVersionCurrent,
  runBootInstaller,
  sanitizeInt,
  VersionedInstallSpec,
} from '../../service-bridge/versioned-installer';

/**
 * CCC authorization integration — NOT upstream Docmost code (#1180).
 *
 * The per-page agent access side tables, installed at boot in remote mode only, on the shared
 * `versioned-installer.ts` protocol (a version stamp on each table, one advisory-locked transaction, a fail-closed
 * bounded retry):
 *
 *   ccc_page_agent_optin(page_access_id → page_access on delete cascade, user_id → users on delete cascade,
 *                        created_at, primary key both)
 *     A person lets their own AI agent reach this restricted page. Keyed to the page's restriction, never to a grant
 *     row: a re-role (delete and re-insert of the grant) keeps it, an unrestrict or a purge drops it.
 *   ccc_page_agent_veto(page_access_id primary key → page_access on delete cascade,
 *                       set_by_id → users on delete set null, created_at)
 *     Opt-ins are refused on this page. Setting it deletes the page's opt-ins in the same transaction, so nothing
 *     downstream reads it.
 *
 * Neither table has an outbox trigger: every write touches `page_access.updated_at`, which is the change signal.
 */
export const AGENT_OPTIN_TABLE = 'ccc_page_agent_optin';
export const AGENT_VETO_TABLE = 'ccc_page_agent_veto';

/** Advisory-lock key serializing the DDL across replicas. Distinct from every other CCC installer's. */
export const AGENT_ACCESS_INSTALL_LOCK_KEY = 118011801;

const VETO_DDL = `
create table if not exists ccc_page_agent_veto (
  page_access_id uuid primary key references page_access(id) on delete cascade,
  set_by_id uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
)`;

const OPTIN_DDL = `
create table if not exists ccc_page_agent_optin (
  page_access_id uuid not null references page_access(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (page_access_id, user_id)
)`;

/** The users cascade deletes by user id. */
const OPTIN_USER_INDEX_DDL = 'create index if not exists ccc_page_agent_optin_user_idx on ccc_page_agent_optin (user_id)';

export const AGENT_ACCESS_VERSION = ddlVersion([VETO_DDL, OPTIN_DDL, OPTIN_USER_INDEX_DDL]);

export const AGENT_ACCESS_INSTALL: VersionedInstallSpec = {
  lockKey: AGENT_ACCESS_INSTALL_LOCK_KEY,
  version: AGENT_ACCESS_VERSION,
  // The first step's foreign keys lock page_access then users (INSTALL_TABLE_LOCK_ORDER); the transaction holds them.
  steps: [{ sql: VETO_DDL, locks: ['page_access', 'users'] }, { sql: OPTIN_DDL }, { sql: OPTIN_USER_INDEX_DDL }],
  functions: [],
  triggers: [],
  extraCurrent: sql<boolean>`(
    obj_description(to_regclass(${AGENT_OPTIN_TABLE}), 'pg_class') = ${AGENT_ACCESS_VERSION}
    and obj_description(to_regclass(${AGENT_VETO_TABLE}), 'pg_class') = ${AGENT_ACCESS_VERSION})`,
  extraStamps: [
    `comment on table ${AGENT_OPTIN_TABLE} is '${AGENT_ACCESS_VERSION}'`,
    `comment on table ${AGENT_VETO_TABLE} is '${AGENT_ACCESS_VERSION}'`,
  ],
};

/** Idempotent: false (and no DDL) when both tables carry this version's stamp. */
export const installAgentAccessTables = (db: Kysely<any>): Promise<boolean> => installVersioned(db, AGENT_ACCESS_INSTALL);

export const agentAccessTablesCurrent = (db: Kysely<any>): Promise<boolean> => isVersionCurrent(db, AGENT_ACCESS_INSTALL);

@Injectable()
export class PageAgentAccessInstaller implements OnApplicationBootstrap {
  private readonly logger = new Logger(PageAgentAccessInstaller.name);
  private readonly maxAttempts = sanitizeInt(process.env.AGENT_ACCESS_INSTALL_MAX_ATTEMPTS, 30, 1);
  private readonly retryMs = sanitizeInt(process.env.AGENT_ACCESS_INSTALL_RETRY_MS, 2000, 0);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    @Inject(AUTHZ_MODE) private readonly mode: AuthzMode,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.mode !== 'remote') {
      this.logger.log('AUTHZ_MODE is not remote — skipping the agent access install (no CCC DDL in native)');
      return;
    }
    await runBootInstaller({
      label: 'agent access tables',
      logger: this.logger,
      maxAttempts: this.maxAttempts,
      retryMs: this.retryMs,
      install: () => installAgentAccessTables(this.db),
    });
  }
}
