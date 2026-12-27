import { IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

/** #1180: the body of every agent access route but the list. Self only: never a userId. */
export class PageAgentAccessDto {
  @IsUUID() pageId!: string;
}

/** #1180: the largest page `POST /api/pages/agent-access/list` answers, and its default. */
export const MAX_AGENT_OPTIN_PAGE = 100;
export const DEFAULT_AGENT_OPTIN_PAGE = 20;

/** #1180: `POST /api/pages/agent-access/list`; `cursor` is the previous page's `meta.nextCursor`. */
export class ListAgentOptInsDto {
  @IsUUID() pageId!: string;
  @IsOptional() @IsString() @MaxLength(512) cursor?: string;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_AGENT_OPTIN_PAGE) limit?: number;
}
