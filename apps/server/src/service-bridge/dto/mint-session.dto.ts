import { IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';
import { SESSION_MINT_KINDS, SessionMintKind } from '../../authz/step-up/session-freshness';
import { EXTERNAL_ID, externalIdMessage } from './external-id';

/** CCC service-bridge — NOT upstream Docmost code. Input for `POST /api/service/session`. */
export class MintSessionDto {
  /**
   * The caller's canonical identity id (same value used for provisioning). The FORK — not the caller —
   * derives the shadow email (`shadowEmailFor(externalId)`) and resolves the workspace, so a caller can
   * only ever name a shadow-namespace subject: it cannot ask the fork to mint a session for an arbitrary
   * Docmost user by id, a real account by email, or a privileged account. Same charset guard as
   * provisioning so it cannot inject an `@`, domain, or whitespace into the derived email.
   */
  @IsString()
  @Matches(EXTERNAL_ID, {
    message: externalIdMessage('externalId'),
  })
  externalId: string;

  /**
   * OPTIONAL platform-resolved client IP (#330). This endpoint is reached ONLY over the loopback service
   * bridge, so Docmost's own `request.ip` here is the relay peer (`127.0.0.1`), never the human's address —
   * and the client IP simply is not present on this hop for the fork to recover. The platform, which DOES
   * know it (it resolves its own `request.ip` against the trusted-proxy predicate in
   * `services/platform/src/boot/trust-proxy.ts`), passes it here so the minted session records where the
   * user actually signed in from.
   *
   * Deliberately NOT `@IsIP`: minting a session IS a sign-in, so a malformed value must degrade to
   * "unknown" (the service stores NULL), never 400 the whole login. The service re-validates with
   * `net.isIP` before the value can reach the `inet` `ip_address` column (a non-address would otherwise
   * 500 the INSERT). Bounded to 45 chars (max IPv6 text length) so an abusive value can't bloat the row.
   */
  @IsOptional()
  @IsString()
  @MaxLength(45)
  clientIp?: string;

  /**
   * OPTIONAL step-up freshness (wiki-v2 #713), epoch seconds: when the human last authenticated to the platform (the
   * OIDC `auth_time` of the platform token asking for this mint) and until when that counts as recent. Both or
   * neither; the window rules (`authTime <= now + 60s`, `authTime < freshUntil <= authTime + 24h`) are checked by
   * `mintFreshness` (authz/step-up/session-freshness.ts) and a violation is a 400. Absent ⇒ the session is not fresh,
   * and `RemoteStepUpInterceptor` refuses its admin-tier routes with `403 step_up_required`.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  authTime?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  freshUntil?: number;

  /**
   * OPTIONAL (wiki-v2 #1180): `browser` for a session relayed to a person's browser, `relay` for one the integrator
   * holds east-west. Stored as the row's `mintKind`; absent ⇒ none, which `BrowserSessionGuard` refuses (fail closed).
   */
  @IsOptional()
  @IsIn(SESSION_MINT_KINDS)
  kind?: SessionMintKind;
}
