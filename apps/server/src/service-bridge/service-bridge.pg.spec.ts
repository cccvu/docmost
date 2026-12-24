import * as postgres from 'postgres';
import { ServiceUnavailableException } from '@nestjs/common';
import { hashPassword } from '../common/helpers';
import { ServiceBridgeService } from './service-bridge.service';
import { WorkspaceResolver } from './workspace-resolver';
import { shadowEmailFor } from './shadow-user';
import {
  requirePg,
  uuid,
  mkReadModelPg,
  bootstrapSchema,
  createReadModelTables,
  mkReadModelDb,
} from './read-model-pg.testkit';

/**
 * Issue #50 — provisioning against a REAL Postgres: the re-provision heal (a plain UPDATE on the conflict key) and
 * the first provision's `INSERT … ON CONFLICT`, which a concurrent first provision reaches (T-044). The unit spec
 * (`service-bridge.service.spec.ts`) asserts both patches' shape through a Kysely double; it NEVER compiles or
 * executes SQL, so it cannot prove:
 *   - the CamelCasePlugin column mapping in `onConflict(oc => oc.columns(['email','workspaceId']))` matches
 *     the real `users_email_workspace_id_unique` constraint (a mismatch here is a production 500 the fake
 *     can't see);
 *   - a planted REAL user is untouched (T-042);
 *   - a same-email row in a FOREIGN workspace is not matched, because the conflict target is
 *     `(email, workspace_id)` (T-043);
 *   - concurrent first-time provisions converge on ONE row under real ON CONFLICT semantics (T-044);
 *   - the no-workspace guard 503s before any write (T-045);
 *   - the heal restores a soft-deleted shadow user (T-046) and de-escalates a tampered one (T-047); it never
 *     writes `deactivated_at`, so a deactivated user stays locked;
 *   - a re-provision heals an existing row without hashing a password; only a first provision hashes.
 *
 * Self-skips without AUTHZ_TEST_PG_URL (the `docmost-authz` lane); the `docmost-authz-pg` lane provides
 * Postgres and sets AUTHZ_REQUIRE_PG=1 so the anti-vacuity guard below reds if that wiring regresses.
 * Full case inventory: the #50 test plan.
 */
// Counts the bcrypt calls; the real hash still runs.
jest.mock('../common/helpers', () => {
  const actual = jest.requireActual('../common/helpers');
  return { ...actual, hashPassword: jest.fn(actual.hashPassword) };
});
const hashPasswordMock = hashPassword as jest.MockedFunction<typeof hashPassword>;

const d = requirePg('provisioning lane');

const SCHEMA = 'service_bridge_provision_pg_spec';
const DEFAULT_WS = uuid(100);
const FOREIGN_WS = uuid(200);

d('ServiceBridgeService.provisionShadowUser on real Postgres (no-takeover upsert, issue #50)', () => {
  let pg: postgres.Sql;
  let appPg: postgres.Sql;
  let db: any;
  let svc: ServiceBridgeService;

  /** Faithful to 20240324T085600-users.ts for the columns provisioning touches (incl. the unique key the
   *  ON CONFLICT target depends on). `gen_random_uuid()` stands in for the extension's `gen_uuid_v7()`. */
  const createUsersTable = async (p: postgres.Sql): Promise<void> => {
    await p`
      create table users (
        id uuid primary key default gen_random_uuid(),
        name varchar,
        email varchar not null,
        email_verified_at timestamptz,
        password varchar,
        role varchar,
        workspace_id uuid references workspaces(id) on delete cascade,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        deleted_at timestamptz,
        deactivated_at timestamptz,
        constraint users_email_workspace_id_unique unique (email, workspace_id)
      )`;
  };

  const countUsers = async (): Promise<number> => {
    const rows = (await pg`select count(*)::int as c from users`) as unknown as Array<{ c: number }>;
    return rows[0].c;
  };

  beforeAll(async () => {
    await bootstrapSchema(SCHEMA);
    pg = mkReadModelPg(SCHEMA, 4);
    appPg = mkReadModelPg(SCHEMA, 2);
    db = mkReadModelDb(appPg);
    await createReadModelTables(pg);
    await createUsersTable(pg);

    const userRepo = {
      findByEmail: async (email: string, workspaceId: string) => {
        const rows = await pg`select * from users where email = ${email} and workspace_id = ${workspaceId} limit 1`;
        return rows[0];
      },
    } as any;
    const sessionService = { createSessionAndToken: async () => 'authtoken' } as any;
    // #455: provisioning tests never touch the session repo — a bare double keeps the constructor shape.
    const userSessionRepo = {} as any;
    // #330: these tests exercise provisionShadowUser only (no session mint), so a no-op CLS stub suffices.
    const cls = { get: () => undefined, set: () => undefined } as any;
    svc = new ServiceBridgeService(
      db,
      userRepo,
      userSessionRepo,
      sessionService,
      new WorkspaceResolver(db),
      cls,
    );
  });

  afterAll(async () => {
    await appPg?.end({ timeout: 5 }).catch(() => undefined);
    await pg?.end({ timeout: 5 }).catch(() => undefined);
  });

  beforeEach(async () => {
    await pg`delete from users`;
    await pg`delete from workspaces`;
    await pg`insert into workspaces (id, name) values (${DEFAULT_WS}, 'default')`;
  });

  it('T-040: creates a plain verified MEMBER with the fork-derived synthetic email + hashed password', async () => {
    const res = await svc.provisionShadowUser({ externalId: 'alice' } as any);

    const rows = await pg`select * from users`;
    expect(rows).toHaveLength(1);
    const row = rows[0] as any;
    expect(row.id).toBe(res.userId);
    expect(res.workspaceId).toBe(DEFAULT_WS);
    expect(row.email).toBe(shadowEmailFor('alice'));
    expect(row.role).toBe('member'); // never elevated
    expect(row.email_verified_at).not.toBeNull();
    expect(row.deleted_at).toBeNull();
    expect(row.password).toMatch(/^\$/); // a real hash...
    expect(row.password).not.toContain('alice'); // ...never the input
  });

  // #486: the lookup a /v1 revoke uses to reach a grant whose holder the platform has no cached mapping for.
  it('lookupShadowUserIds resolves without provisioning: order kept, case-insensitive, soft-deleted included, other workspaces excluded', async () => {
    const alice = await svc.provisionShadowUser({ externalId: 'alice' } as any);
    const bob = await svc.provisionShadowUser({ externalId: 'bob' } as any);
    await pg`update users set deleted_at = now() where id = ${bob.userId}`;
    await pg`insert into workspaces (id, name) values (${FOREIGN_WS}, 'foreign')`;
    await pg`insert into users (email, role, workspace_id) values (${shadowEmailFor('carol')}, 'member', ${FOREIGN_WS})`;
    const before = await countUsers();

    const res = await svc.lookupShadowUserIds(['ALICE', 'nobody', 'bob', 'carol']);

    expect(res).toEqual([
      { externalId: 'ALICE', userId: alice.userId },
      { externalId: 'nobody', userId: null },
      { externalId: 'bob', userId: bob.userId }, // a grant can still reference a soft-deleted shadow
      { externalId: 'carol', userId: null }, // only the fork's own (default) workspace
    ]);
    expect(await countUsers()).toBe(before); // never provisions
    expect((await pg`select deleted_at from users where id = ${bob.userId}`)[0].deleted_at).not.toBeNull(); // never revives
  });

  it('T-041: re-provisioning is idempotent — the heal UPDATE returns the same id, one row', async () => {
    const first = await svc.provisionShadowUser({ externalId: 'alice' } as any);
    const second = await svc.provisionShadowUser({ externalId: 'alice' } as any);

    expect(second.userId).toBe(first.userId);
    expect(await countUsers()).toBe(1);
  });

  // The ticket's core no-takeover claim, on real SQL: a planted REAL user (normal email, elevated role)
  // cannot be matched by a derived shadow address — the upsert inserts a distinct shadow row and leaves the
  // victim byte-for-byte intact.
  it('T-042: a planted real user is untouched and gets no shadow takeover', async () => {
    const victimId = uuid(5);
    await pg`insert into users (id, name, email, password, role, workspace_id)
             values (${victimId}, 'Victim', 'victim@example.edu', 'VICTIM_HASH', 'owner', ${DEFAULT_WS})`;

    const res = await svc.provisionShadowUser({ externalId: 'victim' } as any);

    expect(res.userId).not.toBe(victimId);
    expect(await countUsers()).toBe(2);
    const rows = (await pg`select * from users where id = ${victimId}`) as unknown as Array<any>;
    expect(rows[0]).toMatchObject({
      email: 'victim@example.edu',
      role: 'owner',
      password: 'VICTIM_HASH',
    });
  });

  it('T-043: the conflict target includes workspace — a same-email row in a FOREIGN workspace is not matched', async () => {
    const foreignShadowId = uuid(6);
    const email = shadowEmailFor('alice');
    await pg`insert into workspaces (id, name) values (${FOREIGN_WS}, 'foreign')`;
    await pg`insert into users (id, email, password, role, workspace_id)
             values (${foreignShadowId}, ${email}, 'FOREIGN_HASH', 'member', ${FOREIGN_WS})`;

    const res = await svc.provisionShadowUser({ externalId: 'alice' } as any);

    expect(res.workspaceId).toBe(DEFAULT_WS);
    expect(res.userId).not.toBe(foreignShadowId);
    const rows = (await pg`select workspace_id from users where email = ${email}`) as unknown as Array<any>;
    expect(rows).toHaveLength(2); // one per workspace, no cross-workspace upsert
    const foreign = (await pg`select * from users where id = ${foreignShadowId}`) as unknown as Array<any>;
    expect(foreign[0].password).toBe('FOREIGN_HASH'); // untouched
  });

  it('T-044: concurrent first-time provisions converge on ONE row with the same id', async () => {
    const [a, b] = await Promise.all([
      svc.provisionShadowUser({ externalId: 'alice' } as any),
      svc.provisionShadowUser({ externalId: 'alice' } as any),
    ]);

    expect(a.userId).toBe(b.userId);
    expect(await countUsers()).toBe(1);
  });

  it('a first provision hashes once; named and nameless re-provisions hash nothing and heal the same row, still deactivated', async () => {
    hashPasswordMock.mockClear();
    const first = await svc.provisionShadowUser({ externalId: 'erin', name: 'Erin' } as any);
    expect(hashPasswordMock).toHaveBeenCalledTimes(1);
    const before = (await pg`select password from users where id = ${first.userId}`) as unknown as Array<any>;
    await pg`update users set role = 'owner', deleted_at = now(), deactivated_at = now(), name = 'Stale' where id = ${first.userId}`;

    hashPasswordMock.mockClear();
    const named = await svc.provisionShadowUser({ externalId: 'erin', name: 'Erin Q' } as any);
    const nameless = await svc.provisionShadowUser({ externalId: 'erin' } as any);

    expect(hashPasswordMock).not.toHaveBeenCalled();
    expect([named.userId, nameless.userId]).toEqual([first.userId, first.userId]);
    expect(await countUsers()).toBe(1);
    const rows = (await pg`select * from users where id = ${first.userId}`) as unknown as Array<any>;
    expect(rows[0]).toMatchObject({ name: 'Erin Q', role: 'member', deleted_at: null, password: before[0].password });
    expect(rows[0].deactivated_at).not.toBeNull(); // a re-provision never undoes a deactivation
  });

  it('T-045: no workspace provisioned is a 503 BEFORE any write', async () => {
    await pg`delete from workspaces`;

    await expect(svc.provisionShadowUser({ externalId: 'alice' } as any)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(await countUsers()).toBe(0);
  });

  /**
   * T-046 (companion issue P5 — FIXED). Provisioning is documented as idempotent. A shadow user that was
   * soft-deleted (offboarding / restore to a deleted state) must not stay `deleted_at != null` forever, or
   * mintSession refuses it and the identity can NEVER log into Docmost again. The re-provision heal (a plain
   * UPDATE on the conflict key) resurrects the fork-owned row (`deleted_at = null`) on real Postgres.
   */
  it('T-046: re-provisioning a soft-deleted shadow user resurrects it (deleted_at cleared)', async () => {
    const first = await svc.provisionShadowUser({ externalId: 'bob' } as any);
    await pg`update users set deleted_at = now() where id = ${first.userId}`;

    const second = await svc.provisionShadowUser({ externalId: 'bob' } as any);

    expect(second.userId).toBe(first.userId);
    const rows = (await pg`select * from users where id = ${first.userId}`) as unknown as Array<any>;
    expect(rows[0].deleted_at).toBeNull();
  });

  /**
   * T-047 (companion F3): the re-provision heal (a plain UPDATE on the conflict key) restores a
   * TAMPERED/out-of-band-elevated shadow row to the "plain, live member" shape — role reset to `member` and
   * `deleted_at` cleared — on real Postgres, not just a captured patch shape. `password` is deliberately left
   * untouched by the heal.
   */
  it('T-047 (F3): re-provisioning an out-of-band-elevated + deleted shadow row de-escalates and resurrects it', async () => {
    const first = await svc.provisionShadowUser({ externalId: 'carol' } as any);
    const before = (await pg`select password from users where id = ${first.userId}`) as unknown as Array<any>;
    await pg`update users set role = 'owner', deleted_at = now() where id = ${first.userId}`;

    const second = await svc.provisionShadowUser({ externalId: 'carol' } as any);

    expect(second.userId).toBe(first.userId);
    const rows = (await pg`select * from users where id = ${first.userId}`) as unknown as Array<any>;
    expect(rows[0].role).toBe('member'); // de-escalated (never re-elevated by a re-provision)
    expect(rows[0].deleted_at).toBeNull(); // resurrected
    expect(rows[0].password).toBe(before[0].password); // a credential swap never rides a re-provision
  });

  /**
   * T-048 (companion F2): case-variant `externalId`s must converge on ONE shadow row. The `(email,
   * workspace_id)` unique constraint is case-SENSITIVE and `findByEmail` matches case-INSENSITIVELY, so
   * without the case-normalizing derivation `Dave` and `dave` would insert TWO rows the lookup then resolves
   * ambiguously. With normalization the re-provision heal matches and there is exactly one row.
   */
  it('T-048 (F2): case-variant externalIds converge on ONE shadow row (no duplicate/cross-map)', async () => {
    const a = await svc.provisionShadowUser({ externalId: 'Dave' } as any);
    const b = await svc.provisionShadowUser({ externalId: 'dave' } as any);

    expect(b.userId).toBe(a.userId);
    expect(await countUsers()).toBe(1);
    const rows = (await pg`select email from users`) as unknown as Array<any>;
    expect(rows[0].email).toBe(shadowEmailFor('Dave')); // the normalized (lower-cased) address
    expect(rows[0].email).toBe(shadowEmailFor('dave'));
  });
});
