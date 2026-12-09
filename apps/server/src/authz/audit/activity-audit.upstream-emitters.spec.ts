// Factory mocks keep the upstream controllers' import graphs off bullmq, the database and the collab stack. Each
// controller below gets exactly the collaborators its handler touches.
jest.mock('../../core/page/services/page.service', () => ({ __esModule: true, PageService: class PageService {} }));
jest.mock('../../core/page/services/backlink.service', () => ({ __esModule: true, BacklinkService: class BacklinkService {} }));
jest.mock('../../core/page/services/page-history.service', () => ({
  __esModule: true,
  PageHistoryService: class PageHistoryService {},
}));
jest.mock('../../core/page/page-access/page-access.service', () => ({
  __esModule: true,
  PageAccessService: class PageAccessService {},
}));
jest.mock('../../core/label/label.service', () => ({ __esModule: true, LabelService: class LabelService {} }));
jest.mock('@docmost/db/repos/page/page.repo', () => ({ __esModule: true, PageRepo: class PageRepo {} }));
jest.mock('@docmost/db/repos/comment/comment.repo', () => ({ __esModule: true, CommentRepo: class CommentRepo {} }));
jest.mock('../../core/comment/comment.service', () => ({ __esModule: true, CommentService: class CommentService {} }));
jest.mock('../../ws/ws.service', () => ({ __esModule: true, WsService: class WsService {} }));
jest.mock('../../collaboration/collaboration.util', () => ({ jsonToHtml: () => '', jsonToMarkdown: () => '' }));

import { PageController } from '../../core/page/page.controller';
import { CommentController } from '../../core/comment/comment.controller';
import { AuditLogPayload } from '../../integrations/audit/audit.service';
import { toActivityAuditRow } from './activity-audit.writer';

/**
 * The activity feed's copy of `page.moved_to_space` and `comment.deleted` comes from the REAL upstream emitters (the
 * native move-to-space and comment delete handlers), not from hand-copied payload shapes: each handler runs once with
 * stub collaborators and a capturing audit service, and the captured payload must map to an activity row.
 *
 * Recorded facts about the upstream shapes: move-to-space emits ONE event, for the root page only (the moved
 * descendants ride in `metadata.childPageIds`), and its `spaceId` is the SOURCE space; a comment delete carries its
 * page only in `changes.before.pageId`.
 */
const WS = '0198c2a1-0000-7000-8000-0000000000aa';
const USER = { id: '0198c2a1-0000-7000-8000-000000000001' };
const ROOT = '0198c2a1-7b3e-7c6d-9f10-000000000001';
const CHILD = '0198c2a1-7b3e-7c6d-9f10-000000000002';
const SOURCE = '0198c2a1-7b3e-7c6d-9f10-0000000000e1';
const TARGET = '0198c2a1-7b3e-7c6d-9f10-0000000000e2';
const COMMENT = '0198c2a1-7b3e-7c6d-9f10-0000000000c1';
const ctx = { workspaceId: WS, actorId: USER.id, actorType: 'user' };
const allow = { can: () => true, cannot: () => false };

function capture() {
  const events: AuditLogPayload[] = [];
  return { events, auditService: { log: (p: AuditLogPayload) => void events.push(p) } };
}

describe('activity feed rows from the real upstream emitters', () => {
  it('PageController.movePageToSpace → one page.moved_to_space row for the root, in the SOURCE space', async () => {
    const { events, auditService } = capture();
    const pageService = { movePageToSpace: jest.fn(async () => ({ childPageIds: [CHILD] })) };
    const pageRepo = { findById: jest.fn(async () => ({ id: ROOT, title: 'Root', spaceId: SOURCE, workspaceId: WS })) };
    const controller = new PageController(
      pageService as never,
      pageRepo as never,
      {} as never,
      { createForUser: async () => allow } as never,
      { validateCanEdit: async () => undefined } as never,
      {} as never,
      {} as never,
      auditService as never,
    );
    await controller.movePageToSpace({ pageId: ROOT, spaceId: TARGET } as never, USER as never);

    expect(events).toHaveLength(1);
    expect(events[0].metadata).toMatchObject({ childPageIds: [CHILD] });
    expect(toActivityAuditRow(events[0], ctx)).toEqual({
      workspaceId: WS,
      actorId: USER.id,
      actorType: 'user',
      event: 'page.moved_to_space',
      resourceType: 'page',
      resourceId: ROOT,
      spaceId: SOURCE,
      metadata: null,
    });
  });

  it('CommentController.delete → one comment.deleted row placed on its page (from changes.before.pageId)', async () => {
    const { events, auditService } = capture();
    const comment = { id: COMMENT, pageId: ROOT, spaceId: SOURCE, creatorId: USER.id };
    const controller = new CommentController(
      {} as never,
      { findById: async () => comment, deleteComment: jest.fn(async () => undefined) } as never,
      { findById: async () => ({ id: ROOT, spaceId: SOURCE, workspaceId: WS }) } as never,
      { createForUser: async () => allow } as never,
      { validateCanComment: async () => undefined } as never,
      { emitCommentEvent: () => undefined } as never,
      auditService as never,
    );
    await controller.delete({ commentId: COMMENT } as never, USER as never, { id: WS } as never);

    expect(events).toHaveLength(1);
    expect(events[0].metadata?.pageId).toBeUndefined(); // only in changes.before
    expect(toActivityAuditRow(events[0], ctx)).toEqual({
      workspaceId: WS,
      actorId: USER.id,
      actorType: 'user',
      event: 'comment.deleted',
      resourceType: 'comment',
      resourceId: COMMENT,
      spaceId: SOURCE,
      metadata: { pageId: ROOT },
    });
  });
});
