import { HttpException } from '@nestjs/common';
import { spaceArchived, trashNeedsEdit, trashSubtreeChanged } from './page-delete-errors';
import { PAGE_GUARD_CONFLICTS } from '../../service-bridge/page-guard-conflict.interceptor';
import { ARCHIVED_SPACE_MOVE } from '../../service-bridge/page-restriction-guard.installer';

/**
 * The SPA shows these coded refusals verbatim, so each is a sentence a person can act on: it says that nothing changed
 * and what to do next. Codes and statuses are what clients key on; they never change with the wording.
 */
const body = (e: HttpException) => ({ status: e.getStatus(), ...(e.getResponse() as { message: string; code: string }) });

describe('lifecycle refusal wording', () => {
  it.each([
    [trashNeedsEdit(), 403, 'trash_needs_edit', /nothing was moved to the trash/, /Ask someone who can edit/],
    [trashSubtreeChanged(), 409, 'trash_subtree_changed', /nothing was moved/, /Try again\.$/],
    [spaceArchived(), 409, 'space_archived', /nothing was deleted/, /A workspace admin must restore the space first\.$/],
  ])('%#: a sentence that says nothing changed and what to do', (err, status, code, nothing, next) => {
    const b = body(err as HttpException);
    expect({ status: b.status, code: b.code }).toEqual({ status, code });
    expect(b.message).toMatch(/^[A-Z].*\.$/);
    expect(b.message).toMatch(nothing);
    expect(b.message).toMatch(next);
  });

  it('a move out of an archived space names who can restore it', () => {
    expect(PAGE_GUARD_CONFLICTS[ARCHIVED_SPACE_MOVE]).toMatch(/A workspace admin must restore the space first\.$/);
  });
});
