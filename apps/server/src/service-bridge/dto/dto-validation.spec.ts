import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { CONTENT_SEARCH_MAX_LIMIT, ContentSearchDto } from './content-search.dto';
import { PdpSearchService } from '../../authz/search/pdp-search.service';
import { ContentCursorDto, ContentListDto, ContentSortDto } from './content-read.dto';
import { MintSessionDto } from './mint-session.dto';
import { ProvisionUserDto } from './provision-user.dto';
import { SessionExternalIdDto } from './session-external-id.dto';
import { LookupUsersDto } from './lookup-users.dto';
import { AddSpaceMemberDto, CreateSpaceDto, SpaceMemberPreviewDto, UpdateSpaceMemberDto } from './space-admin.dto';
import {
  AddGroupMembersDto,
  CreateGroupDto,
  EnsureDefaultGroupDto,
  GroupMembershipLookupDto,
  UpdateGroupDto,
} from './group-admin.dto';
import { PageAuthzStateDto } from './page-authz-state.dto';
import { TitleCandidatesDto, ValidateContentDto } from './page-import.dto';

/**
 * These DTOs' class-validator decorators are the load-bearing input guard for the new service-bridge ops (the
 * global ValidationPipe enforces them at the edge). The wire/spy specs never run them through validation, so
 * without this spec, removing a constraint (`@Max(100)`, `@IsUUID`, `@IsIn`, `@IsNotEmpty`, `@IsISO8601`, …)
 * would red nothing. Here we run each DTO through `validate()` so a dropped constraint fails a test.
 */
const errCount = async <T extends object>(cls: new () => T, obj: unknown): Promise<number> =>
  (await validate(plainToInstance(cls, obj as any))).length;

// A valid RFC-4122 v4 UUID (version nibble 4, variant nibble 8) — @IsUUID rejects a wrong-variant value.
const UUID = '00000000-0000-4000-8000-000000000001';

describe('service-bridge DTO validation (constraints are load-bearing)', () => {
  // #545: the page-state read. Mode exclusivity is the service's (a 400 there); these are the field constraints.
  describe('PageAuthzStateDto', () => {
    it('accepts 1..500 uuids, and a limit of 1..500 with an optional subtree root and keyset position', async () => {
      expect(await errCount(PageAuthzStateDto, { pageIds: [UUID] })).toBe(0);
      expect(await errCount(PageAuthzStateDto, { pageIds: Array.from({ length: 500 }, () => UUID) })).toBe(0);
      expect(await errCount(PageAuthzStateDto, { limit: 500, subtreeRootId: UUID, after: UUID })).toBe(0);
      expect(await errCount(PageAuthzStateDto, { limit: 1 })).toBe(0);
    });
    it('rejects an empty or over-500 id list, a non-uuid id / root / after, and an out-of-range limit', async () => {
      expect(await errCount(PageAuthzStateDto, { pageIds: [] })).toBeGreaterThan(0);
      expect(await errCount(PageAuthzStateDto, { pageIds: Array.from({ length: 501 }, () => UUID) })).toBeGreaterThan(0);
      expect(await errCount(PageAuthzStateDto, { pageIds: ['nope'] })).toBeGreaterThan(0);
      expect(await errCount(PageAuthzStateDto, { limit: 5, subtreeRootId: 'nope' })).toBeGreaterThan(0);
      expect(await errCount(PageAuthzStateDto, { limit: 5, after: 'nope' })).toBeGreaterThan(0);
      expect(await errCount(PageAuthzStateDto, { limit: 0 })).toBeGreaterThan(0);
      expect(await errCount(PageAuthzStateDto, { limit: 501 })).toBeGreaterThan(0);
    });
  });

  describe('ContentSearchDto', () => {
    // #215: one page-size cap. The openapi `maximum` is pinned to this constant by service-bridge.contract.spec.ts;
    // this pins it to the engine's own clamp, so the three cannot drift apart.
    it('caps limit at exactly the search engine clamp', async () => {
      expect(CONTENT_SEARCH_MAX_LIMIT).toBe(PdpSearchService['MAX_LIMIT']);
      expect(await errCount(ContentSearchDto, { userId: UUID, query: 'x', limit: CONTENT_SEARCH_MAX_LIMIT })).toBe(0);
      expect(await errCount(ContentSearchDto, { userId: UUID, query: 'x', limit: CONTENT_SEARCH_MAX_LIMIT + 1 })).toBeGreaterThan(0);
    });
    it('accepts a valid search request', async () => {
      expect(await errCount(ContentSearchDto, { userId: UUID, query: 'hello', limit: 25, offset: 0 })).toBe(0);
    });
    it('rejects a non-uuid or missing userId', async () => {
      expect(await errCount(ContentSearchDto, { userId: 'nope', query: 'x' })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { query: 'x' })).toBeGreaterThan(0);
    });
    it('rejects an empty or over-long query', async () => {
      expect(await errCount(ContentSearchDto, { userId: UUID, query: '' })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { userId: UUID, query: 'a'.repeat(1025) })).toBeGreaterThan(0);
    });
    it('rejects a limit over 100 / below 1 and a negative offset', async () => {
      expect(await errCount(ContentSearchDto, { userId: UUID, query: 'x', limit: 101 })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { userId: UUID, query: 'x', limit: 0 })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { userId: UUID, query: 'x', offset: -1 })).toBeGreaterThan(0);
    });

    // #615 filters + the on-behalf-of service leg.
    it('accepts every #615 filter and a service principal id of any uuid version', async () => {
      expect(
        await errCount(ContentSearchDto, {
          userId: UUID,
          query: 'x',
          lastUpdatedById: UUID,
          parentPageId: UUID,
          labelName: 'road-map',
          updatedSince: '2026-01-01T00:00:00.000Z',
          updatedUntil: '2026-02-01T00:00:00Z',
          serviceSubjectId: UUID,
        }),
      ).toBe(0);
      // A platform id is a uuid COLUMN value: a non-v4 / non-RFC-variant one is still a real service account id.
      expect(
        await errCount(ContentSearchDto, { userId: UUID, query: 'x', serviceSubjectId: '00000000-0000-0000-0000-000000000001' }),
      ).toBe(0);
    });
    it('normalizes a label name as Docmost stores it before checking its grammar', async () => {
      const dto = plainToInstance(ContentSearchDto, { userId: UUID, query: 'x', labelName: '  Road Map ' });
      expect(dto.labelName).toBe('road-map');
      expect(await validate(dto)).toHaveLength(0);
    });
    it('rejects a non-uuid editor / parent, a bad label, a non-ISO bound and a malformed service principal id', async () => {
      const base = { userId: UUID, query: 'x' };
      expect(await errCount(ContentSearchDto, { ...base, lastUpdatedById: 'nope' })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { ...base, parentPageId: 'nope' })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { ...base, labelName: 'a/b' })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { ...base, labelName: '~lead' })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { ...base, labelName: 'a'.repeat(101) })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { ...base, labelName: '   ' })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { ...base, updatedSince: 'yesterday' })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { ...base, updatedUntil: 'not-a-date' })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { ...base, serviceSubjectId: 'svc-1' })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { ...base, serviceSubjectId: `${UUID}x` })).toBeGreaterThan(0);
      expect(await errCount(ContentSearchDto, { ...base, serviceSubjectId: 42 })).toBeGreaterThan(0);
    });
  });

  describe('ContentSortDto', () => {
    it('accepts the allowlisted fields + directions', async () => {
      expect(await errCount(ContentSortDto, { field: 'updatedAt', direction: 'desc' })).toBe(0);
      expect(await errCount(ContentSortDto, { field: 'title', direction: 'asc' })).toBe(0);
    });
    it('rejects an out-of-allowlist field or a bad direction', async () => {
      expect(await errCount(ContentSortDto, { field: 'password', direction: 'asc' })).toBeGreaterThan(0);
      expect(await errCount(ContentSortDto, { field: 'title', direction: 'sideways' })).toBeGreaterThan(0);
    });
  });

  describe('ContentCursorDto', () => {
    it('accepts a legacy timestamp cursor and a generic value cursor', async () => {
      expect(await errCount(ContentCursorDto, { updatedAt: '2026-01-01T00:00:00.000Z', id: 'x' })).toBe(0);
      expect(await errCount(ContentCursorDto, { value: 'Roadmap', id: 'x' })).toBe(0);
    });
    it('rejects a missing id or a non-ISO updatedAt', async () => {
      expect(await errCount(ContentCursorDto, { value: 'x' })).toBeGreaterThan(0);
      expect(await errCount(ContentCursorDto, { updatedAt: 'not-a-date', id: 'x' })).toBeGreaterThan(0);
    });
  });

  describe('ContentListDto (filters + nested sort/cursor)', () => {
    it('accepts a valid filtered + sorted request', async () => {
      expect(
        await errCount(ContentListDto, {
          ids: [UUID],
          limit: 50,
          titleContains: 'road',
          sort: { field: 'title', direction: 'asc' },
          before: { value: 'road', id: 'x' },
        }),
      ).toBe(0);
    });
    it('rejects a non-uuid id in the set and an over-cap limit', async () => {
      expect(await errCount(ContentListDto, { ids: ['nope'], limit: 10 })).toBeGreaterThan(0);
      expect(await errCount(ContentListDto, { ids: [UUID], limit: 101 })).toBeGreaterThan(0);
    });
    it('validates the NESTED sort object (an invalid sort field fails)', async () => {
      expect(
        await errCount(ContentListDto, { ids: [UUID], limit: 10, sort: { field: 'evil', direction: 'asc' } }),
      ).toBeGreaterThan(0);
    });
  });

  /**
   * Issue #50 — the shadow-session DTOs. `externalId` is interpolated into the synthetic email
   * (`<externalId>@shadow.wiki-v2.internal`), so its charset is the no-injection boundary: an `@`, a
   * space, or a `/` must never reach the derivation, and neither may an over-long value overflow the
   * (varchar) email column. `name` is display-only but length-bounded for the same reason.
   */
  describe('ProvisionUserDto (externalId charset + name length are the no-injection boundary)', () => {
    it('T-035: accepts platform-style identity ids (uuid / opaque id charset)', async () => {
      expect(await errCount(ProvisionUserDto, { externalId: UUID })).toBe(0);
      expect(await errCount(ProvisionUserDto, { externalId: 'AbC-123_x.y+z', name: 'Alice' })).toBe(0);
      expect(await errCount(ProvisionUserDto, { externalId: 'a'.repeat(128) })).toBe(0);
      expect(await errCount(ProvisionUserDto, { externalId: 'a'.repeat(128), name: 'n'.repeat(255) })).toBe(0);
    });

    it('T-035: rejects any externalId that could break out of the derived local part', async () => {
      const hostile = [
        'a@b', // injects a domain boundary
        'a b', // whitespace
        'a/b',
        'a\\b',
        'a\nb',
        'a@shadow.wiki-v2.internal', // a full address
        '', // empty
        'a'.repeat(129), // over the local-part cap
        'héllo', // non-ASCII
      ];
      for (const externalId of hostile) {
        expect(await errCount(ProvisionUserDto, { externalId })).toBeGreaterThan(0);
      }
      expect(await errCount(ProvisionUserDto, {})).toBeGreaterThan(0); // missing
    });

    it('T-035: rejects an over-long display name and accepts an omitted one', async () => {
      expect(await errCount(ProvisionUserDto, { externalId: UUID, name: 'n'.repeat(256) })).toBeGreaterThan(0);
      expect(await errCount(ProvisionUserDto, { externalId: UUID })).toBe(0);
    });
  });

  describe('MintSessionDto (same no-injection boundary as provisioning)', () => {
    it('T-035: accepts a uuid and rejects a domain-bearing externalId', async () => {
      expect(await errCount(MintSessionDto, { externalId: UUID })).toBe(0);
      expect(await errCount(MintSessionDto, { externalId: 'a@b' })).toBeGreaterThan(0);
      expect(await errCount(MintSessionDto, { externalId: 'a'.repeat(129) })).toBeGreaterThan(0);
      expect(await errCount(MintSessionDto, {})).toBeGreaterThan(0);
    });

    // #330: clientIp is OPTIONAL and deliberately NOT @IsIP-validated at the DTO — a malformed value must not
    // 400 a sign-in (the service degrades it to NULL). Only the length bound is enforced here, so an abusive
    // value can't reach the row; syntactic IP validation is the service's job (trustedClientIp).
    it('#330: clientIp is optional, tolerates non-IP strings, but is length-bounded at 45', async () => {
      expect(await errCount(MintSessionDto, { externalId: UUID })).toBe(0); // omitted is fine
      expect(await errCount(MintSessionDto, { externalId: UUID, clientIp: '203.0.113.7' })).toBe(0);
      expect(await errCount(MintSessionDto, { externalId: UUID, clientIp: '2001:db8::1' })).toBe(0);
      // A non-address string still validates at the DTO (the service maps it to NULL, never a 400/500).
      expect(await errCount(MintSessionDto, { externalId: UUID, clientIp: 'not-an-ip' })).toBe(0);
      // At-limit VALID case: the longest legal IPv6 text (IPv4-mapped) is exactly 45 chars and MUST pass —
      // pins @MaxLength(45) so nobody tightens it below 45 and starts 400-ing long-IPv6 sign-ins undetected.
      const maxIpv6 = '0000:0000:0000:0000:0000:ffff:255.255.255.255';
      expect(maxIpv6.length).toBe(45);
      expect(await errCount(MintSessionDto, { externalId: UUID, clientIp: maxIpv6 })).toBe(0);
      // Over the 45-char IPv6-text bound → rejected.
      expect(await errCount(MintSessionDto, { externalId: UUID, clientIp: 'a'.repeat(46) })).toBeGreaterThan(0);
    });

    // #713: the step-up pair is optional integers; the cross-field window is mintFreshness's (session-freshness.spec).
    it('#713: authTime/freshUntil are optional non-negative integers', async () => {
      expect(await errCount(MintSessionDto, { externalId: UUID, authTime: 1_800_000_000, freshUntil: 1_800_007_200 })).toBe(0);
      expect(await errCount(MintSessionDto, { externalId: UUID, authTime: 1.5 })).toBeGreaterThan(0);
      expect(await errCount(MintSessionDto, { externalId: UUID, freshUntil: '1800007200' })).toBeGreaterThan(0);
      expect(await errCount(MintSessionDto, { externalId: UUID, authTime: -1 })).toBeGreaterThan(0);
      expect(await errCount(MintSessionDto, { externalId: UUID, freshUntil: true })).toBeGreaterThan(0);
    });

    // #1180: the mint kind is one of two literals or absent (absent or null ⇒ no kind stored, which BrowserSessionGuard
    // refuses).
    it('kind: browser | relay, optional; anything else is a 400', async () => {
      expect(await errCount(MintSessionDto, { externalId: UUID, kind: 'browser' })).toBe(0);
      expect(await errCount(MintSessionDto, { externalId: UUID, kind: 'relay' })).toBe(0);
      for (const bad of ['Browser', 'native', '', 1, true, ['browser']]) {
        expect(await errCount(MintSessionDto, { externalId: UUID, kind: bad })).toBeGreaterThan(0);
      }
    });
  });

  /*
   * #455 — the session-lifecycle DTO for POST /api/service/session/{revoke,restore}. Same no-injection
   * boundary as provisioning/minting: `externalId` is interpolated into the synthetic shadow email, so the
   * charset guard is the security boundary that stops a caller from deactivating an arbitrary/real/privileged
   * account. Only the wire/pg specs exercise these ops and they bypass the DTO (pg) or send clean input
   * (client), so WITHOUT this block, dropping the @Matches guard would red nothing.
   */
  describe('SessionExternalIdDto (revoke/restore — externalId charset is the no-injection boundary)', () => {
    it('T-035: accepts platform-style identity ids (uuid / opaque id charset)', async () => {
      expect(await errCount(SessionExternalIdDto, { externalId: UUID })).toBe(0);
      expect(await errCount(SessionExternalIdDto, { externalId: 'AbC-123_x.y+z' })).toBe(0);
      expect(await errCount(SessionExternalIdDto, { externalId: 'a'.repeat(128) })).toBe(0);
    });

    it('T-035: rejects any externalId that could break out of the derived shadow-email local part', async () => {
      const hostile = [
        'a@b', // injects a domain boundary
        'a b', // whitespace
        'a/b',
        'a\\b',
        'a\nb',
        'a@shadow.wiki-v2.internal', // a full address
        '', // empty
        'a'.repeat(129), // over the 128-char cap
        'héllo', // non-ASCII
      ];
      for (const externalId of hostile) {
        expect(await errCount(SessionExternalIdDto, { externalId })).toBeGreaterThan(0);
      }
      expect(await errCount(SessionExternalIdDto, {})).toBeGreaterThan(0); // missing
    });
  });

  // #486: `POST /api/service/users/lookup` derives a shadow email from EACH id, so the same charset guard applies
  // element-wise; the batch is bounded (1..256, the /v1 revoke cap).
  describe('LookupUsersDto (each externalId is the no-injection boundary; bounded batch)', () => {
    it('accepts 1..256 well-formed ids', async () => {
      expect(await errCount(LookupUsersDto, { externalIds: [UUID] })).toBe(0);
      expect(await errCount(LookupUsersDto, { externalIds: Array.from({ length: 256 }, (_, i) => `id-${i}`) })).toBe(0);
    });

    it('rejects an empty, oversized, missing or hostile batch', async () => {
      expect(await errCount(LookupUsersDto, { externalIds: [] })).toBeGreaterThan(0);
      expect(await errCount(LookupUsersDto, { externalIds: Array.from({ length: 257 }, (_, i) => `id-${i}`) })).toBeGreaterThan(0);
      expect(await errCount(LookupUsersDto, {})).toBeGreaterThan(0);
      expect(await errCount(LookupUsersDto, { externalIds: 'alice' })).toBeGreaterThan(0);
      for (const bad of ['a@b', 'a b', '', 'a@shadow.wiki-v2.internal', 'héllo']) {
        expect(await errCount(LookupUsersDto, { externalIds: [UUID, bad] })).toBeGreaterThan(0);
      }
    });
  });

  /**
   * #486 rule M: the member re-role must name its actor so the fork can refuse a self-raising write. The field
   * is REQUIRED (fail closed): a caller that omits it gets a 400, never an unchecked write.
   */
  describe('UpdateSpaceMemberDto (actorExternalId is required — rule M fails closed)', () => {
    it('accepts a role plus a well-formed actorExternalId', async () => {
      expect(await errCount(UpdateSpaceMemberDto, { role: 'writer', actorExternalId: UUID })).toBe(0);
    });

    it('rejects a missing, empty or hostile actorExternalId, and an unknown role', async () => {
      expect(await errCount(UpdateSpaceMemberDto, { role: 'writer' })).toBeGreaterThan(0);
      for (const actorExternalId of ['', 'a@b', 'a b', 'a'.repeat(129)]) {
        expect(await errCount(UpdateSpaceMemberDto, { role: 'writer', actorExternalId })).toBeGreaterThan(0);
      }
      expect(await errCount(UpdateSpaceMemberDto, { role: 'owner', actorExternalId: UUID })).toBeGreaterThan(0);
    });
  });

  /** #616 import helpers: the batch bounds are the DTO's; oversized CONTENT is a per-item answer, not a 400. */
  describe('ValidateContentDto / TitleCandidatesDto', () => {
    const item = { format: 'markdown', content: '# x' };

    it('validate-content: 1..50 items of markdown|html with string content (any length — too_large is per item)', async () => {
      expect(await errCount(ValidateContentDto, { items: [item] })).toBe(0);
      expect(await errCount(ValidateContentDto, { items: Array.from({ length: 50 }, () => item) })).toBe(0);
      expect(await errCount(ValidateContentDto, { items: [{ format: 'html', content: 'x'.repeat(600 * 1024) }] })).toBe(0);
      expect(await errCount(ValidateContentDto, { items: [] })).toBeGreaterThan(0);
      expect(await errCount(ValidateContentDto, { items: Array.from({ length: 51 }, () => item) })).toBeGreaterThan(0);
      expect(await errCount(ValidateContentDto, { items: [{ format: 'json', content: '{}' }] })).toBeGreaterThan(0);
      expect(await errCount(ValidateContentDto, { items: [{ format: 'html' }] })).toBeGreaterThan(0);
      expect(await errCount(ValidateContentDto, { items: [{ format: 'html', content: 5 }] })).toBeGreaterThan(0);
    });

    it('title-candidates: a space uuid, an optional uuid-or-null parent, 1..50 titles of 1..255 chars', async () => {
      const ok = { spaceId: UUID, titles: ['A'] };
      expect(await errCount(TitleCandidatesDto, ok)).toBe(0);
      expect(await errCount(TitleCandidatesDto, { ...ok, parentPageId: null })).toBe(0);
      expect(await errCount(TitleCandidatesDto, { ...ok, parentPageId: UUID })).toBe(0);
      expect(await errCount(TitleCandidatesDto, { ...ok, titles: ['t'.repeat(255)] })).toBe(0);
      expect(await errCount(TitleCandidatesDto, { ...ok, spaceId: 'nope' })).toBeGreaterThan(0);
      expect(await errCount(TitleCandidatesDto, { ...ok, parentPageId: 'nope' })).toBeGreaterThan(0);
      expect(await errCount(TitleCandidatesDto, { ...ok, titles: [] })).toBeGreaterThan(0);
      expect(await errCount(TitleCandidatesDto, { ...ok, titles: Array.from({ length: 51 }, () => 'A') })).toBeGreaterThan(0);
      expect(await errCount(TitleCandidatesDto, { ...ok, titles: [''] })).toBeGreaterThan(0);
      expect(await errCount(TitleCandidatesDto, { ...ok, titles: ['t'.repeat(256)] })).toBeGreaterThan(0);
    });
  });

  /**
   * #616: the keyed space create. The three keyed fields are optional but ALL-OR-NONE (a partial key is a 400, never
   * an unkeyed create the caller believed was keyed), with the ledger's bounds.
   */
  describe('CreateSpaceDto (keyed create: all three keyed fields or none)', () => {
    const base = { name: 'Engineering', creatorExternalId: 'ext-1' };
    const keyed = { idempotencyKey: 'k-1', idempotencyNamespace: 'user:ext-1', fingerprint: 'a'.repeat(64) };
    const failing = async (obj: object) =>
      (await validate(plainToInstance(CreateSpaceDto, obj))).map((e) => e.property).sort();

    it('accepts no keyed field, or all three within bounds', async () => {
      expect(await errCount(CreateSpaceDto, base)).toBe(0);
      expect(await errCount(CreateSpaceDto, { ...base, ...keyed })).toBe(0);
      expect(
        await errCount(CreateSpaceDto, { ...base, ...keyed, idempotencyKey: 'k'.repeat(255), idempotencyNamespace: 'n'.repeat(128) }),
      ).toBe(0);
    });

    it('rejects a partial key: every missing keyed field is reported', async () => {
      expect(await failing({ ...base, idempotencyKey: 'k-1' })).toEqual(['fingerprint', 'idempotencyNamespace']);
      expect(await failing({ ...base, fingerprint: keyed.fingerprint })).toEqual(['idempotencyKey', 'idempotencyNamespace']);
      expect(await failing({ ...base, idempotencyNamespace: 'ns', fingerprint: keyed.fingerprint })).toEqual(['idempotencyKey']);
    });

    it('rejects out-of-bounds values', async () => {
      for (const over of [
        { idempotencyKey: '' },
        { idempotencyKey: 'k'.repeat(256) },
        { idempotencyNamespace: 'n'.repeat(129) },
        { fingerprint: 'A'.repeat(64) },
        { fingerprint: 'a'.repeat(63) },
        { idempotencyKey: null },
      ]) {
        expect(await errCount(CreateSpaceDto, { ...base, ...keyed, ...over })).toBeGreaterThan(0);
      }
    });
  });

  // wiki-v2 #797: a space add names exactly one subject; the group DTOs take identities by externalId only.
  describe('AddSpaceMemberDto (externalId XOR groupId, optional mode)', () => {
    const base = { role: 'writer', addedByExternalId: 'ext-a' };
    it('accepts a user add, a group add, and both modes', async () => {
      expect(await errCount(AddSpaceMemberDto, { ...base, externalId: 'ext-b' })).toBe(0);
      expect(await errCount(AddSpaceMemberDto, { ...base, groupId: UUID })).toBe(0);
      expect(await errCount(AddSpaceMemberDto, { ...base, groupId: UUID, mode: 'atLeast' })).toBe(0);
      expect(await errCount(AddSpaceMemberDto, { ...base, externalId: 'ext-b', mode: 'set' })).toBe(0);
    });
    it('rejects neither, both, a non-uuid group, a bad externalId and an unknown mode', async () => {
      expect(await errCount(AddSpaceMemberDto, base)).toBeGreaterThan(0);
      expect(await errCount(AddSpaceMemberDto, { ...base, externalId: 'ext-b', groupId: UUID })).toBeGreaterThan(0);
      expect(await errCount(AddSpaceMemberDto, { ...base, groupId: 'nope' })).toBeGreaterThan(0);
      expect(await errCount(AddSpaceMemberDto, { ...base, externalId: 'bad id' })).toBeGreaterThan(0);
      expect(await errCount(AddSpaceMemberDto, { ...base, externalId: 'ext-b', mode: 'lower' })).toBeGreaterThan(0);
      expect(await errCount(AddSpaceMemberDto, { role: 'writer', externalId: 'ext-b' })).toBeGreaterThan(0); // no actor
    });
    it('the preview validates groupId and mode as the add does', async () => {
      expect(await errCount(SpaceMemberPreviewDto, { action: 'add', groupId: UUID, role: 'reader', addedByExternalId: 'a', mode: 'atLeast' })).toBe(0);
      expect(await errCount(SpaceMemberPreviewDto, { action: 'add', groupId: 'nope' })).toBeGreaterThan(0);
      expect(await errCount(SpaceMemberPreviewDto, { action: 'add', mode: 'down' })).toBeGreaterThan(0);
    });
  });

  describe('group DTOs (#797)', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `ext-${i}`);
    it('create/update need a 1..100-char trimmed name and the actor; description ≤ 500', async () => {
      expect(await errCount(CreateGroupDto, { name: 'Team', actorExternalId: 'a' })).toBe(0);
      expect(await errCount(CreateGroupDto, { name: '   ', actorExternalId: 'a' })).toBeGreaterThan(0);
      expect(await errCount(CreateGroupDto, { name: 'x'.repeat(101), actorExternalId: 'a' })).toBeGreaterThan(0);
      expect(await errCount(CreateGroupDto, { name: 'Team' })).toBeGreaterThan(0);
      expect(await errCount(CreateGroupDto, { name: 'Team', description: 'd'.repeat(501), actorExternalId: 'a' })).toBeGreaterThan(0);
      expect(await errCount(UpdateGroupDto, { description: '', actorExternalId: 'a' })).toBe(0);
      expect(await errCount(UpdateGroupDto, { name: 'x' })).toBeGreaterThan(0);
    });
    it('member add: 1..200 externalIds of the shadow charset (never an empty batch)', async () => {
      expect(await errCount(AddGroupMembersDto, { externalIds: ids(200), actorExternalId: 'a' })).toBe(0);
      expect(await errCount(AddGroupMembersDto, { externalIds: ids(201), actorExternalId: 'a' })).toBeGreaterThan(0);
      expect(await errCount(AddGroupMembersDto, { externalIds: [], actorExternalId: 'a' })).toBeGreaterThan(0);
      expect(await errCount(AddGroupMembersDto, { externalIds: ['bad id'], actorExternalId: 'a' })).toBeGreaterThan(0);
    });
    it('ensure: 0..200 externalIds and a name; lookup: one externalId', async () => {
      expect(await errCount(EnsureDefaultGroupDto, { name: 'Basic', externalIds: [] })).toBe(0);
      expect(await errCount(EnsureDefaultGroupDto, { name: 'Basic', externalIds: ids(201) })).toBeGreaterThan(0);
      expect(await errCount(EnsureDefaultGroupDto, { externalIds: [] })).toBeGreaterThan(0);
      expect(await errCount(GroupMembershipLookupDto, { externalId: 'ext-1' })).toBe(0);
      expect(await errCount(GroupMembershipLookupDto, { externalId: 'a b' })).toBeGreaterThan(0);
    });
    // "Bridge group routes accept only user externalIds": no member-carrying DTO has a group field, so the whitelisting
    // ValidationPipe can never hand a group id to the service (forbidNonWhitelisted proves the key is not a property).
    it.each([
      ['AddGroupMembersDto', AddGroupMembersDto, { externalIds: ['ext-1'], actorExternalId: 'a' }],
      ['EnsureDefaultGroupDto', EnsureDefaultGroupDto, { name: 'Basic', externalIds: ['ext-1'] }],
    ] as const)('%s has no group-id member field', async (_n, cls, ok) => {
      for (const key of ['groupId', 'groupIds', 'memberGroupIds', 'userIds']) {
        const errs = await validate(plainToInstance(cls as any, { ...ok, [key]: [UUID] }) as object, {
          whitelist: true,
          forbidNonWhitelisted: true,
        });
        expect([key, errs.some((e) => e.property === key)]).toEqual([key, true]);
      }
    });
  });
});
