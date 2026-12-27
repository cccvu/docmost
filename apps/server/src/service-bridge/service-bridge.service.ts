import { ForbiddenException, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { randomBytes } from 'crypto';
import { isIP } from 'node:net';
import { ClsService } from 'nestjs-cls';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { executeTx } from '@docmost/db/utils';
import { User } from '@docmost/db/types/entity.types';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { UserSessionRepo } from '@docmost/db/repos/session/user-session.repo';
import { hashPassword, isUserDisabled } from '../common/helpers';
import { SessionService } from '../core/session/session.service';
import {
  AuditContext,
  AUDIT_CONTEXT_KEY,
} from '../common/middlewares/audit-context.middleware';
import { ProvisionUserDto } from './dto/provision-user.dto';
import { isShadowEmail, shadowEmailFor } from './shadow-user';
import { WorkspaceResolver } from './workspace-resolver';
import { SessionFreshness, SessionMintKind, stampSessionMint } from '../authz/step-up/session-freshness';
import { decode as decodeJwt } from 'jsonwebtoken';

/**
 * CCC service-bridge — NOT upstream Docmost code.
 *
 * Session brokerage + shadow-user provisioning for the platform (or any implementer of the documented
 * service contract). The fork owns provisioning (writing its OWN database) and mints sessions without a
 * password; the platform never writes Docmost's `users` table or uses native `/api/auth/login`. This is NOT a
 * generic impersonation primitive (see `mintSession`).
 *
 * Both endpoints are keyed on the caller's opaque `externalId`; the fork — not the caller — derives the
 * shadow email and resolves the workspace, so the caller never handles Docmost-internal ids.
 */
/** One entry of `POST /api/service/users/lookup` (#486): `userId` is null when no shadow user exists. */
export interface ShadowUserLookup {
  externalId: string;
  userId: string | null;
}

@Injectable()
export class ServiceBridgeService {
  private readonly logger = new Logger(ServiceBridgeService.name);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly userRepo: UserRepo,
    private readonly userSessionRepo: UserSessionRepo,
    private readonly sessionService: SessionService,
    private readonly workspaces: WorkspaceResolver,
    private readonly cls: ClsService,
  ) {}

  /**
   * Ensure a fork-owned shadow member exists for the platform identity, and return its Docmost user id +
   * the workspace it lives in. Idempotent (re-provision after a crash is safe): the synthetic email
   * guarantees the upsert can only ever match a row the fork owns, never a real Docmost user. Always a
   * plain `member` — never elevated. The fork resolves its OWN default workspace so the caller stays
   * ignorant of Docmost's internal ids.
   */
  async provisionShadowUser(
    dto: ProvisionUserDto,
  ): Promise<{ userId: string; workspaceId: string }> {
    const workspaceId = await this.workspaces.resolveDefaultWorkspaceId();
    const email = shadowEmailFor(dto.externalId);
    // CCC (real names): the platform owns the user's display name and passes it here. When a
    // name IS provided we (re)write it; when it is NOT — e.g. the space control-plane
    // re-provision, which knows only the externalId — we must NOT clobber an existing good
    // name with the UUID fallback, so `name` is included in the heal patch only when
    // the caller actually supplied one. On the first INSERT we still need a non-null value,
    // so fall back to the externalId there (a later named provision then heals it).
    const providedName = dto.name?.trim() || null;
    const insertName = providedName ?? dto.externalId;

    // Idempotent re-provision is a self-HEAL, not just a touch (#272): an existing row is healed by a plain UPDATE
    // on the conflict key, so a re-provision (every sign-in) never pays for a password hash. A shadow row the fork
    // itself owns (guaranteed by the reserved-domain email = the conflict key) must come back in the exact "plain,
    // live member" shape provisioning promises. So the heal:
    //   - clears `deletedAt` — a soft-deleted shadow user (fork DB restore, offboard) is resurrected
    //     (without this, `mintSession` refuses "deleted"/"disabled" forever — #272 P5);
    //   - forces `role: 'member'` — an out-of-band-elevated shadow row is de-escalated back to plain
    //     member (the literal is never caller-supplied, so this STRENGTHENS the no-escalation property:
    //     provisioning can only ever write `'member'`, never a privileged role — the sibling `space_members`
    //     upsert resets `role` the same way);
    //   - refreshes `emailVerifiedAt`;
    //   - refreshes `name` ONLY when the caller supplied one (see the `providedName` note above) — a
    //     nameless re-provision preserves the existing name rather than resetting it to the UUID.
    // It deliberately does NOT touch `password`. NOTE: it does NOT clear `deactivatedAt` — a deliberate admin
    // deactivation is not undone by a re-provision (and `disqualify` still refuses a deactivated user via
    // `isUserDisabled`). The insert's conflict update below repeats this patch as a literal (the namespace-writers
    // fitness spec reads only literal patches; the unit spec pins the two equal). No row: hash and insert below.
    const healed = await this.db
      .updateTable('users')
      .set({
        ...(providedName ? { name: providedName } : {}),
        emailVerifiedAt: new Date(),
        deletedAt: null,
        role: 'member',
      })
      .where('email', '=', email)
      .where('workspaceId', '=', workspaceId)
      .returning('id')
      .executeTakeFirst();
    if (healed) {
      this.logger.log(
        `provisioned shadow member ${healed.id} (externalId=${dto.externalId} ws=${workspaceId})`,
      );
      return { userId: healed.id, workspaceId };
    }

    // Unusable password: sessions are minted (not password-logged-in), and native login is disabled in
    // remote mode anyway — so a random hash that no one holds is purely to satisfy the column shape.
    const password = await hashPassword(randomBytes(24).toString('base64url'));

    const row = await this.db
      .insertInto('users')
      .values({
        name: insertName,
        email,
        password,
        role: 'member',
        workspaceId,
        emailVerifiedAt: new Date(),
      })
      // The same heal as the UPDATE above, for a row a concurrent first provision inserted between the two.
      .onConflict((oc) =>
        oc.columns(['email', 'workspaceId']).doUpdateSet({
          ...(providedName ? { name: providedName } : {}),
          emailVerifiedAt: new Date(),
          deletedAt: null,
          role: 'member',
        }),
      )
      .returning('id')
      .executeTakeFirstOrThrow();

    this.logger.log(
      `provisioned shadow member ${row.id} (externalId=${dto.externalId} ws=${workspaceId})`,
    );
    return { userId: row.id, workspaceId };
  }

  /**
   * #486 — the shadow user ids for a batch of platform identities, WITHOUT provisioning any. For a caller that
   * must reach a grant the platform has no cached mapping for (a /v1 page-permission revoke or re-role): the
   * mapping can be missing while the shadow user — and its grants — exist (a shadow created on the fork side,
   * e.g. a member add's actor, or a cleared stale cache). Provisioning instead would be a side effect, and its
   * upsert would resurrect a soft-deleted shadow. Same derivation and case-insensitive match as
   * {@link findShadowUserId}, soft-deleted rows included (a grant can still reference one); one query.
   */
  async lookupShadowUserIds(externalIds: string[]): Promise<ShadowUserLookup[]> {
    const workspaceId = await this.workspaces.resolveDefaultWorkspaceId();
    const emails = [...new Set(externalIds.map((id) => shadowEmailFor(id)))];
    const rows = await this.db
      .selectFrom('users')
      .select(['id', 'email'])
      .where('workspaceId', '=', workspaceId)
      .where((eb) => eb(eb.fn('lower', ['email']), 'in', emails))
      .execute();
    const byEmail = new Map(rows.map((r) => [r.email.toLowerCase(), r.id]));
    return externalIds.map((externalId) => ({
      externalId,
      userId: byEmail.get(shadowEmailFor(externalId)) ?? null,
    }));
  }

  /**
   * #486 — the shadow user id for a platform identity WITHOUT provisioning one. For identities that are only
   * COMPARED, never written (the actor of a member re-role, rule M): a never-provisioned identity has no Docmost
   * user, so it cannot be — or be in a group that is — the subject of any membership row, and creating a user
   * just to compare would be a side effect. Same derivation + lookup as mint/deactivate: the lower-cased shadow
   * email (so an id's case variants resolve to ONE user), soft-deleted rows included (a membership row can still
   * reference one).
   */
  async findShadowUserId(externalId: string): Promise<string | null> {
    const workspaceId = await this.workspaces.resolveDefaultWorkspaceId();
    const user = await this.userRepo.findByEmail(shadowEmailFor(externalId), workspaceId);
    return user?.id ?? null;
  }

  /**
   * Mint a Docmost session for a fork-owned shadow user, named only by the caller's `externalId`. This is
   * DELIBERATELY NOT a "log in as anyone" primitive: the fork wraps `externalId` into the shadow namespace
   * itself, so the caller cannot select an arbitrary Docmost identity — and, as retained defense-in-depth,
   * it still refuses any resolved user that is missing, deleted, privileged (`role != member`), or (should
   * a row be tampered/mis-provisioned) outside the shadow namespace. Refusals are a uniform 403 (no
   * enumeration); the specific reason is logged, not returned.
   */
  async mintSession(
    externalId: string,
    clientIp?: string,
    freshness?: SessionFreshness,
    kind?: SessionMintKind,
  ): Promise<string> {
    const workspaceId = await this.workspaces.resolveDefaultWorkspaceId();
    const email = shadowEmailFor(externalId);
    const user = await this.userRepo.findByEmail(email, workspaceId);
    const reason = this.disqualify(user);
    if (reason) {
      this.logger.warn(
        `service/session refused (${reason}) externalId=${externalId} ws=${workspaceId}`,
      );
      throw new ForbiddenException('not a mintable shadow user');
    }
    // #330: record the PLATFORM-resolved client IP on the new session, not the loopback relay peer Docmost
    // observes on this east-west hop. MUST run before createSessionAndToken, which reads `ipAddress` from
    // the CLS audit context (session.service.ts).
    this.applyClientIp(clientIp);
    const authToken = await this.sessionService.createSessionAndToken(user);
    if (freshness || kind) await this.recordMint(authToken, user, freshness, kind);
    this.logger.log(
      `minted session for shadow member ${user.id} ws=${workspaceId}${freshness ? ` freshUntil=${freshness.freshUntil}` : ''}${kind ? ` kind=${kind}` : ''}`,
    );
    return authToken;
  }

  /**
   * #713, #1180: record the platform's step-up freshness and the mint kind on the row `createSessionAndToken` just
   * inserted — named by the token's own `sessionId`, so exactly that row and never another session of the user. The
   * token has not left this process yet, so nobody can use the row before it is stamped. If it cannot be stamped, the
   * session is revoked and the mint fails: handing back a session the platform believes fresh (or browser-minted) but
   * the fork reads otherwise would loop the human through step-up forever.
   */
  private async recordMint(
    authToken: string,
    user: User,
    freshness: SessionFreshness | undefined,
    kind: SessionMintKind | undefined,
  ): Promise<void> {
    const payload = decodeJwt(authToken, { json: true });
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : undefined;
    const stamped = sessionId ? await stampSessionMint(this.db, sessionId, user.id, { freshness, kind }) : false;
    if (stamped) return;
    if (sessionId) {
      await this.userSessionRepo.revokeById(sessionId, user.id, user.workspaceId).catch(() => undefined);
    }
    this.logger.error(`service/session could not record step-up freshness for shadow member ${user.id}`);
    throw new InternalServerErrorException('session freshness could not be recorded');
  }

  /**
   * #455 — fork-side instant revocation. Deactivate a fork-owned shadow user so a disabled platform
   * identity can no longer read/write wiki content through an already-issued fork credential: set
   * `deactivatedAt` (the platform-wide `isUserDisabled` predicate every fork auth entrypoint enforces —
   * `jwt.strategy` on `/api/*`, `onAuthenticate` on new collab connections, and `mintSession.disqualify`
   * on re-mint) AND revoke its live `user_sessions` (so `/api/*` is cut on the very next request). The
   * caller (platform `disable()`) additionally force-disconnects the user's LIVE collab sockets via the
   * gateway — see the controller.
   *
   * Keyed only on the caller's opaque `externalId`; the fork derives the shadow email + resolves the
   * workspace, so a caller can only ever deactivate a shadow-namespace subject. IDEMPOTENT (re-stamping
   * `deactivatedAt` and re-revoking already-revoked sessions are both no-ops) so it composes with
   * `disable()`'s non-atomic retry-before-enable teardown. A never-provisioned identity (no shadow user)
   * is a benign no-op success. Sets `deactivatedAt`, NEVER `deletedAt` (disable is reversible; soft-delete
   * is a different, one-way lifecycle). We deliberately do NOT call the native `deactivateUser`
   * (workspace.service.ts): it is upstream, requires an admin `authUser` context, and throws
   * "already deactivated" — incompatible with idempotent retry.
   */
  async deactivateShadowUser(externalId: string): Promise<{
    userId: string | null;
    deactivated: boolean;
    sessionsRevoked: number;
  }> {
    const workspaceId = await this.workspaces.resolveDefaultWorkspaceId();
    const email = shadowEmailFor(externalId);
    const user = await this.userRepo.findByEmail(email, workspaceId);
    if (!user) {
      // Never-logged-in identity: nothing to deactivate. A benign no-op, not an error — the platform kill
      // is already complete on its side and there is no fork credential to revoke.
      return { userId: null, deactivated: false, sessionsRevoked: 0 };
    }
    // Count active sessions for the audit trail BEFORE the sweep (an informational number; a session
    // racing in between is irrelevant to the security outcome, which `deactivatedAt` enforces regardless).
    const active = await this.userSessionRepo.findActiveByUser(
      user.id,
      workspaceId,
    );
    await executeTx(this.db, async (trx) => {
      await this.userRepo.updateUser(
        { deactivatedAt: new Date() },
        user.id,
        workspaceId,
        trx,
      );
      await this.userSessionRepo.revokeByUserId(user.id, workspaceId, trx);
    });
    this.logger.log(
      `deactivated shadow user ${user.id} (externalId=${externalId} ws=${workspaceId} sessionsRevoked=${active.length})`,
    );
    return { userId: user.id, deactivated: true, sessionsRevoked: active.length };
  }

  /**
   * #455 — paired with {@link deactivateShadowUser}: clear `deactivatedAt` so a re-enabled platform
   * identity can sign in and use the wiki again. The provision upsert deliberately does NOT clear
   * `deactivatedAt` (a re-provision must not silently undo an admin deactivation), so this explicit restore
   * is the ONLY path back. IDEMPOTENT: a no-op success when there is no shadow user or it is already
   * active. Revives NO sessions/keys/tokens (those are terminally revoked platform-side, #117) — re-enable
   * forces a fresh login. Touches ONLY `deactivatedAt`, never `deletedAt`.
   */
  async reactivateShadowUser(externalId: string): Promise<{
    userId: string | null;
    reactivated: boolean;
  }> {
    const workspaceId = await this.workspaces.resolveDefaultWorkspaceId();
    const email = shadowEmailFor(externalId);
    const user = await this.userRepo.findByEmail(email, workspaceId);
    if (!user || !user.deactivatedAt) {
      // No shadow user yet, or already active — nothing to clear. Benign no-op.
      return { userId: user?.id ?? null, reactivated: false };
    }
    await this.userRepo.updateUser(
      { deactivatedAt: null },
      user.id,
      workspaceId,
    );
    this.logger.log(
      `reactivated shadow user ${user.id} (externalId=${externalId} ws=${workspaceId})`,
    );
    return { userId: user.id, reactivated: true };
  }

  /**
   * #330 — overwrite the CLS audit context's `ipAddress` with the platform-resolved client IP so the minted
   * session records where the human actually signed in from. `AuditContextMiddleware` already ran on this
   * loopback `/api/service/session` request and set `ipAddress` to the relay peer (`127.0.0.1`), so we
   * ALWAYS overwrite — never leave it — or the session would persist that confidently-wrong value. A valid
   * non-loopback address is stored; anything else (absent / junk / loopback / unspecified) becomes NULL: the
   * honest "not known", and the only value safe for the `inet` column (a non-address would 500 the INSERT).
   * Mirrors PlatformAuditService.setActorId's get→mutate→set.
   */
  private applyClientIp(clientIp?: string): void {
    const resolved = this.trustedClientIp(clientIp);
    const ctx = this.cls.get<AuditContext>(AUDIT_CONTEXT_KEY);
    if (ctx) {
      ctx.ipAddress = resolved;
      this.cls.set(AUDIT_CONTEXT_KEY, ctx);
    }
    // No context (a mint outside the request middleware — none exists today): session.service.ts defaults
    // ipAddress to null, so there is nothing unsafe to record.
  }

  /**
   * A syntactically valid, non-loopback/unspecified client IP, else null. The platform is the trust source
   * (it resolved this from its own trusted-proxy predicate) — this is a defensive scalar check so a junk or
   * relay-peer value can never reach the `inet` `ip_address` column. Loopback in the spellings that reach us
   * (`::1`, `127.0.0.0/8`, dual-stack `::ffff:127.*`) and the unspecified address are "not a client".
   */
  private trustedClientIp(clientIp?: string): string | null {
    const ip = clientIp?.trim();
    if (!ip || isIP(ip) === 0) return null;
    // A scoped/zoned IPv6 literal (`fe80::1%eth0`) passes `net.isIP` (→ 6) but Postgres `inet` REJECTS the
    // `%zone` suffix, so storing it would 500 the INSERT — the exact non-address crash this check exists to
    // stop. A zoned address is link-local and never a real remote client anyway, so → null.
    if (ip.includes('%')) return null;
    const v = ip.toLowerCase();
    const v4 = v.startsWith('::ffff:') ? v.slice('::ffff:'.length) : v;
    if (v === '::1' || v === '::' || v4.startsWith('127.') || v4 === '0.0.0.0') {
      return null;
    }
    return ip;
  }

  private disqualify(user?: User): string | null {
    if (!user) return 'no such user';
    // "Not usable" is the platform-wide `isUserDisabled` (deactivatedAt OR deletedAt), the same predicate
    // every native auth entrypoint enforces (jwt.strategy, token/auth services). Checking only `deletedAt`
    // would fail OPEN: a workspace-admin-DEACTIVATED shadow member (which sets `deactivatedAt`, not
    // `deletedAt`) would still mint a live session.
    if (isUserDisabled(user)) return 'disabled';
    if (user.role !== 'member') return `privileged role ${user.role ?? 'null'}`;
    if (!isShadowEmail(user.email)) return 'outside shadow namespace';
    return null;
  }
}
