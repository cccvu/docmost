import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { IsExpectedVersion } from '../../service-bridge/resource-version';

/** Page permission role vocabulary (schema: reader → #viewer, writer → #editor). */
export type PageGrantRole = 'reader' | 'writer';

/**
 * #486: the grantee batch cap per id list — the same 256 the platform's `/v1` relay enforces
 * (`services/platform/src/content/acl/acl.dto.ts` MAX_GRANTEES; duplicated because the fork cannot import the
 * platform across the AGPL boundary). Bounds the per-call write set on the native path too.
 */
export const MAX_PAGE_GRANTEES = 256;

export class RestrictPageDto {
  @IsUUID() pageId!: string;
  /**
   * #616: the page ACL version the caller last read (`GET …/permissions` `version`), or `"*"` (the page exists). When
   * sent, it is compared inside the write's transaction under the page's ACL lock — a stale one is a 412
   * `precondition_failed` with nothing changed. Absent = no compare.
   */
  @IsExpectedVersion() expectedVersion?: string;
}

/**
 * `requireActorCoverage` is ACCEPTED AND IGNORED (#673): A3 (unrestrict refused unless the actor can edit the page
 * and no direct sub-page would be exposed) runs on every unrestrict, whatever the body says.
 * The field stays declared — validated as a boolean — so the platform relay, which keeps sending `true`, validates
 * against this fork in both directions of a rolling deploy (an old platform against a new fork, and a new platform
 * against an old fork that still needs it). Never read it: a client flag must not decide an authorization.
 */
export class RemoveRestrictionDto extends RestrictPageDto {
  @IsOptional() @IsBoolean() requireActorCoverage?: boolean;
}

export class AddPagePermissionDto {
  @IsUUID() pageId!: string;
  @IsIn(['reader', 'writer']) role!: PageGrantRole;
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_PAGE_GRANTEES) @IsUUID('all', { each: true }) userIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_PAGE_GRANTEES) @IsUUID('all', { each: true }) groupIds?: string[];
  @IsExpectedVersion() expectedVersion?: string;
}

export class RemovePagePermissionDto {
  @IsUUID() pageId!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_PAGE_GRANTEES) @IsUUID('all', { each: true }) userIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_PAGE_GRANTEES) @IsUUID('all', { each: true }) groupIds?: string[];
  @IsExpectedVersion() expectedVersion?: string;
}

/** Exactly one of `userId` / `groupId` names the grant (enforced in the service — a 400 otherwise). */
export class UpdatePagePermissionDto {
  @IsUUID() pageId!: string;
  @IsIn(['reader', 'writer']) role!: PageGrantRole;
  @IsOptional() @IsUUID() userId?: string;
  @IsOptional() @IsUUID() groupId?: string;
  @IsExpectedVersion() expectedVersion?: string;
}

/** The ACL write a preview runs (and rolls back): the five real routes, by name. */
export const RESTRICTION_PREVIEW_ACTIONS = ['restrict', 'unrestrict', 'add', 'remove', 'update'] as const;
export type RestrictionPreviewAction = (typeof RESTRICTION_PREVIEW_ACTIONS)[number];

/**
 * #616: `POST /api/pages/restriction-preview` — `action` plus exactly the body of the real route it previews
 * (restrict / remove-restriction / add-permission / remove-permission / update-permission), each field validated as
 * that route validates it; a field another action takes is ignored, as the real route's whitelist would drop it.
 * `restriction-preview.dto.spec` pins that every real DTO's fields are accepted here.
 */
export class RestrictionPreviewDto {
  @IsUUID() pageId!: string;
  @IsIn(RESTRICTION_PREVIEW_ACTIONS) action!: RestrictionPreviewAction;
  @IsOptional() @IsIn(['reader', 'writer']) role?: PageGrantRole;
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_PAGE_GRANTEES) @IsUUID('all', { each: true }) userIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_PAGE_GRANTEES) @IsUUID('all', { each: true }) groupIds?: string[];
  @IsOptional() @IsUUID() userId?: string;
  @IsOptional() @IsUUID() groupId?: string;
  /** Accepted and ignored, as on `RemoveRestrictionDto` (#673): the preview runs A3 on every unrestrict. */
  @IsOptional() @IsBoolean() requireActorCoverage?: boolean;
  @IsExpectedVersion() expectedVersion?: string;
}

export class ListPagePermissionsDto {
  @IsUUID() pageId!: string;
  @IsOptional() @IsString() query?: string;
}

/** #1172: `POST /api/pages/permission-info` — the Access tab's restriction summary for one page. */
export class PageRestrictionInfoDto {
  @IsUUID() pageId!: string;
}

/** #1172: the largest page `POST /api/pages/permissions` answers (and its default). */
export const MAX_GRANT_PAGE = 100;
export const DEFAULT_GRANT_PAGE = 20;

/**
 * #1172: `POST /api/pages/permissions` — one page of a restricted page's own grants. No `query`: upstream's search
 * matches e-mail addresses, which this read never exposes. `cursor` is the previous page's `meta.nextCursor`.
 */
export class ListPageGrantsDto {
  @IsUUID() pageId!: string;
  @IsOptional() @IsString() @MaxLength(512) cursor?: string;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_GRANT_PAGE) limit?: number;
}
