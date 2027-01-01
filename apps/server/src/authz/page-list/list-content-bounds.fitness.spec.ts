import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

/**
 * FITNESS — the comment list and the trash list keep their content bounds wired at their upstream seams.
 *
 * The bounds live in CCC code (`authz/comment-resolution/comment-list-content.ts`, `authz/page-list/trash-content.ts`),
 * but they take effect only through three upstream call sites, which an upstream bump or a merge can silently undo:
 *   - `PageRepo.getDeletedPagesInSpace` selects no `content` (the service reads it within the byte budget);
 *   - `PageService.getDeletedSpacePages` calls `attachTrashContent` on the repo's result BEFORE
 *     `filterAccessiblePageIds`, so every row it returns was read before its access decision;
 *   - `CommentRepo.findPageComments` selects its columns with `selectCommentListColumns` (no `content`), never
 *     `selectAll`, and returns its paginated result through `attachBoundedCommentContent`, passing its own
 *     `pagination` (which tells a backward page, flagged, from a forward one, cut).
 * The anti-vacuity block runs each checker over mutated copies and requires each to go red.
 */
const SRC = join(__dirname, '..', '..');
const PAGE_REPO = join(SRC, 'database', 'repos', 'page', 'page.repo.ts');
const PAGE_SERVICE = join(SRC, 'core', 'page', 'services', 'page.service.ts');
const COMMENT_REPO = join(SRC, 'database', 'repos', 'comment', 'comment.repo.ts');

function findMethod(text: string, cls: string, name: string): { file: ts.SourceFile; method?: ts.MethodDeclaration } {
  const file = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
  let method: ts.MethodDeclaration | undefined;
  const visit = (n: ts.Node) => {
    if (ts.isClassDeclaration(n) && n.name?.text === cls) {
      for (const m of n.members) if (ts.isMethodDeclaration(m) && m.name.getText(file) === name) method = m;
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return { file, method };
}

/** Every call in `root` whose callee is `<something>.<name>` or `<name>`, in source order. */
function calls(root: ts.Node, name: string): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      const callee = ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : '';
      if (callee === name) out.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

const mentionsContent = (c: ts.CallExpression): boolean => {
  let hit = false;
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) && /^((pages|comments)\.)?content$/.test(n.text)) hit = true;
    ts.forEachChild(n, visit);
  };
  c.arguments.forEach(visit);
  return hit;
};

export function trashRepoViolations(text: string): string[] {
  const { method } = findMethod(text, 'PageRepo', 'getDeletedPagesInSpace');
  if (!method?.body) return ['PageRepo.getDeletedPagesInSpace not found: re-seat the trash content bound'];
  const out: string[] = [];
  if (!calls(method.body, 'executeWithCursorPagination').length) out.push('getDeletedPagesInSpace no longer paginates');
  for (const name of ['select', 'selectAll']) {
    for (const c of calls(method.body, name)) {
      if (name === 'selectAll' || mentionsContent(c)) out.push(`getDeletedPagesInSpace selects content: ${c.getText()}`);
    }
  }
  return out;
}

export function trashServiceViolations(text: string): string[] {
  const { method } = findMethod(text, 'PageService', 'getDeletedSpacePages');
  if (!method?.body) return ['PageService.getDeletedSpacePages not found: re-seat the trash content bound'];
  const out: string[] = [];
  const repo = calls(method.body, 'getDeletedPagesInSpace');
  const attach = calls(method.body, 'attachTrashContent');
  const filter = calls(method.body, 'filterAccessiblePageIds');
  if (repo.length !== 1) out.push(`expected one getDeletedPagesInSpace call, found ${repo.length}`);
  if (attach.length !== 1) out.push(`expected one attachTrashContent call, found ${attach.length}`);
  if (filter.length !== 1) out.push(`expected one filterAccessiblePageIds call, found ${filter.length}`);
  if (out.length) return out;
  if (!(repo[0].getStart() < attach[0].getStart() && attach[0].getStart() < filter[0].getStart())) {
    out.push('the order must be getDeletedPagesInSpace, then attachTrashContent, then filterAccessiblePageIds');
  }
  // Its result must become the listed rows: `result = await attachTrashContent(this.db, result, …)`.
  const stmt = attach[0].parent?.parent;
  const assigned =
    stmt &&
    ts.isAwaitExpression(attach[0].parent) &&
    ts.isBinaryExpression(stmt) &&
    stmt.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    stmt.left.getText() === 'result' &&
    attach[0].arguments[1]?.getText() === 'result';
  if (!assigned) out.push('attachTrashContent must take and replace `result`: result = await attachTrashContent(this.db, result, …)');
  return out;
}

export function commentListViolations(text: string): string[] {
  const { method } = findMethod(text, 'CommentRepo', 'findPageComments');
  if (!method?.body) return ['CommentRepo.findPageComments not found: re-seat the comment content bound'];
  const out: string[] = [];
  const columns = calls(method.body, '$call').filter((c) => c.arguments[0]?.getText() === 'selectCommentListColumns');
  if (columns.length !== 1) out.push(`expected one $call(selectCommentListColumns), found ${columns.length}`);
  if (calls(method.body, 'selectAll').length) out.push('findPageComments uses selectAll');
  for (const c of calls(method.body, 'select')) if (mentionsContent(c)) out.push(`findPageComments selects content: ${c.getText()}`);
  // The paginated result must be what the helper returns: `return attachBoundedCommentContent(this.db, pageId, await
  // executeWithCursorPagination(query, …), pagination)`.
  const page = calls(method.body, 'executeWithCursorPagination');
  const attach = calls(method.body, 'attachBoundedCommentContent');
  if (page.length !== 1) out.push(`expected one executeWithCursorPagination call, found ${page.length}`);
  if (attach.length !== 1) out.push(`expected one attachBoundedCommentContent call, found ${attach.length}`);
  if (out.length) return out;
  const arg = attach[0].arguments[2];
  const wraps =
    attach[0].arguments.length === 4 &&
    attach[0].arguments[0].getText() === 'this.db' &&
    attach[0].arguments[1].getText() === 'pageId' &&
    !!arg &&
    ts.isAwaitExpression(arg) &&
    arg.expression === page[0] &&
    attach[0].arguments[3].getText() === 'pagination';
  if (!wraps) out.push('attachBoundedCommentContent must wrap the page: attachBoundedCommentContent(this.db, pageId, await executeWithCursorPagination(…), pagination)');
  if (!ts.isReturnStatement(attach[0].parent)) out.push('findPageComments must return attachBoundedCommentContent(…)');
  return out;
}

describe('list content bounds stay wired at their upstream seams', () => {
  const repo = readFileSync(PAGE_REPO, 'utf8');
  const service = readFileSync(PAGE_SERVICE, 'utf8');
  const comments = readFileSync(COMMENT_REPO, 'utf8');

  it('PageRepo.getDeletedPagesInSpace selects no content', () => {
    expect(trashRepoViolations(repo)).toEqual([]);
  });

  it('PageService.getDeletedSpacePages: repo, then attachTrashContent, then the access filter', () => {
    expect(trashServiceViolations(service)).toEqual([]);
  });

  it('CommentRepo.findPageComments selects no content and returns its page through attachBoundedCommentContent', () => {
    expect(commentListViolations(comments)).toEqual([]);
  });

  describe('anti-vacuity: each mutation goes red', () => {
    it('the trash repo selecting content again', () => {
      const mutated = repo.replace(
        /(getDeletedPagesInSpace\([^)]*\)\s*\{[\s\S]*?\.select\(this\.baseFields\))/,
        "$1\n      .select('content')",
      );
      expect(mutated).not.toBe(repo);
      expect(trashRepoViolations(mutated).join()).toMatch(/selects content/);
      const all = repo.replace(/(getDeletedPagesInSpace\([^)]*\)\s*\{[\s\S]*?)\.select\(this\.baseFields\)/, '$1.selectAll()');
      expect(all).not.toBe(repo);
      expect(trashRepoViolations(all).join()).toMatch(/selects content/);
      expect(trashRepoViolations('class PageRepo {}')).toHaveLength(1);
    });

    it('the service filtering before the content read, dropping it, or discarding its result', () => {
      const { method } = findMethod(service, 'PageService', 'getDeletedSpacePages');
      const body = method!.getText();
      const attachLine = body.split('\n').find((l) => l.includes('attachTrashContent('))!;
      const dropped = service.replace(body, body.replace(attachLine, ''));
      expect(trashServiceViolations(dropped).join()).toMatch(/attachTrashContent call, found 0/);
      const discarded = service.replace(body, body.replace(attachLine, attachLine.replace('result = await', 'await')));
      expect(trashServiceViolations(discarded).join()).toMatch(/take and replace/);
      // Move the content read after the filter's block (just before the final return).
      const reordered = service.replace(
        body,
        body.replace(attachLine, '').replace(/\n(\s*)return result;\n(\s*)\}$/, `\n${attachLine}\n$1return result;\n$2}`),
      );
      expect(reordered).not.toBe(dropped);
      expect(trashServiceViolations(reordered).join()).toMatch(/order must be/);
    });

    it('the comment list going back to selectAll, or selecting content again', () => {
      const mutated = comments.replace(/\.\$call\(selectCommentListColumns\)/, ".selectAll('comments')");
      expect(mutated).not.toBe(comments);
      const v = commentListViolations(mutated).join();
      expect(v).toMatch(/found 0/);
      expect(v).toMatch(/selectAll/);
      const content = comments.replace(/(\.\$call\(selectCommentListColumns\))/, "$1\n      .select('comments.content')");
      expect(content).not.toBe(comments);
      expect(commentListViolations(content).join()).toMatch(/selects content/);
      expect(commentListViolations('class CommentRepo {}')).toHaveLength(1);
    });

    it('the comment list returning the page without the helper, discarding its result, reading another page, or not passing its pagination', () => {
      const unwrapped = comments
        .replace('return attachBoundedCommentContent(this.db, pageId, await executeWithCursorPagination(', 'return executeWithCursorPagination(')
        .replace(/\}\), pagination\);(\s*\}\s*async updateComment)/, '});$1');
      expect(unwrapped).not.toBe(comments);
      expect(commentListViolations(unwrapped).join()).toMatch(/attachBoundedCommentContent call, found 0/);
      // The helper called, its result discarded: the paginated page (with no content) is returned.
      const discarded = comments.replace(
        'return attachBoundedCommentContent(this.db, pageId, await executeWithCursorPagination(',
        'const page = await executeWithCursorPagination(',
      ).replace(/\}\), pagination\);(\s*\}\s*async updateComment)/, '});\n    await attachBoundedCommentContent(this.db, pageId, page, pagination);\n    return page;$1');
      expect(discarded).not.toBe(comments);
      expect(commentListViolations(discarded).join()).toMatch(/must wrap the page[\s\S]*must return/);
      const otherPage = comments.replace('attachBoundedCommentContent(this.db, pageId,', 'attachBoundedCommentContent(this.db, otherPageId,');
      expect(otherPage).not.toBe(comments);
      expect(commentListViolations(otherPage).join()).toMatch(/must wrap the page/);
      const noDirection = comments.replace(/\}\), pagination\);(\s*\}\s*async updateComment)/, '}), {});$1');
      expect(noDirection).not.toBe(comments);
      expect(commentListViolations(noDirection).join()).toMatch(/must wrap the page/);
    });
  });
});
