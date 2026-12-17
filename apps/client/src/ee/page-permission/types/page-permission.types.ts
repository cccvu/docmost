export enum PagePermissionRole {
  READER = "reader",
  WRITER = "writer",
}

export type IAddPagePermission = {
  pageId: string;
  role: PagePermissionRole;
  userIds?: string[];
  groupIds?: string[];
};

export type IRemovePagePermission = {
  pageId: string;
  userIds?: string[];
  groupIds?: string[];
};

export type IUpdatePagePermissionRole = {
  pageId: string;
  role: PagePermissionRole;
  userId?: string;
  groupId?: string;
};

// CCC #1172: the fork's `POST /pages/permission-info`. It names no ancestor, so no ancestor title can be shown.
export type IPageRestrictionInfo = {
  hasDirectRestriction: boolean;
  hasInheritedRestriction: boolean;
  hasUnrestrictedSubpages: boolean;
  userAccess: {
    canView: boolean;
    canEdit: boolean;
    canManage: boolean;
  };
};

type IPagePermissionBase = {
  id: string;
  name: string;
  role: string;
  createdAt: string;
};

export type IPagePermissionUser = IPagePermissionBase & {
  type: "user";
  email?: string; // CCC #1172: absent in remote mode
  avatarUrl: string | null;
};

export type IPagePermissionGroup = IPagePermissionBase & {
  type: "group";
  memberCount?: number; // CCC #1172: absent in remote mode
  isDefault: boolean;
};

export type IPagePermissionMember = IPagePermissionUser | IPagePermissionGroup;
