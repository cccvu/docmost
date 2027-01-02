import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

/**
 * FITNESS — the comment list and the trash list keep their content bounds wired at their upstream seams.
 *
 * The bounds live in CCC code (`authz/comment-resolution/comment-list-content.ts`, `authz/page-list/trash-content.ts`),
 * but they take effect only through three upstream call sites (and the trash list's CCC composition), which an upstream bump or a merge can silently undo:
 *   - `PageRepo.getDeletedPagesInSpace` selects no `content` (the service reads it within the byte budget);
 *   - `PageService.getDeletedSpacePages` is exactly `return listTrashPage(…)` with its own arguments, and inside
 *     `trash-content.ts` `listTrashPage` runs the access walk (`authorizedTrashPage`: the repo's windows, gated by
 *     `filterAccessiblePageIds`) BEFORE `attachTrashContent`, so only viewable rows are paged, reach a cursor, or
 *     have their content read;
 *   - `CommentRepo.findPageComments` selects its columns with `selectCommentListColumns` (no `content`), never
 *     `selectAll`, and returns its paginated result through `attachBoundedCommentContent`, passing its own
 *     `pagination` (which tells a backward page, flagged, from a forward one, cut).
 * The anti-vacuity block runs each checker over mutated copies and requires each to go red.
 */
const SRC = join(__dirname, '..', '..');
const PAGE_REPO = join(SRC, 'database', 'repos', 'page', 'page.repo.ts');
const PAGE_SERVICE = join(SRC, 'core', 'page', 'services', 'page.service.ts');
const COMMENT_REPO = join(SRC, 'database', 'repos', 'comment', 'comment.repo.ts');
const TRASH_CONTENT = join(__dirname, 'trash-content.ts');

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
  if (!method?.body) return ['PageService.getDeletedSpacePages not found: re-seat the trash list'];
  const out: string[] = [];
  for (const name of ['filterAccessiblePageIds', 'getDeletedPagesInSpace', 'attachTrashContent']) {
    const n = calls(method.body, name).length;
    if (n) out.push(`getDeletedSpacePages calls ${name} itself (${n}): the trash list is listTrashPage's alone`);
  }
  const params = method.parameters.map((p) => p.name.getText());
  const [stmt, ...rest] = method.body.statements;
  const call = stmt && ts.isReturnStatement(stmt) && stmt.expression && ts.isCallExpression(stmt.expression) ? stmt.expression : undefined;
  const deps = call?.arguments[0];
  const ownDeps =
    !!deps &&
    ts.isObjectLiteralExpression(deps) &&
    deps.properties.length === 3 &&
    ['db', 'pageRepo', 'pagePermissionRepo'].every((k) =>
      deps.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText() === k && p.initializer.getText() === `this.${k}`),
    );
  const exact =
    rest.length === 0 &&
    !!call &&
    ts.isIdentifier(call.expression) &&
    call.expression.text === 'listTrashPage' &&
    call.arguments.length === 4 &&
    ownDeps &&
    call.arguments.slice(1).map((a) => a.getText()).join() === params.join();
  if (!exact) {
    out.push(`getDeletedSpacePages must be exactly: return listTrashPage({ db: this.db, pageRepo: this.pageRepo, pagePermissionRepo: this.pagePermissionRepo }, ${params.join(', ')})`);
  }
  return out;
}

function findFunction(file: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  return file.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name);
}

/** The object-literal property `name` of `obj`, if `obj` is an object literal. */
function prop(obj: ts.Node | undefined, name: string): ts.ObjectLiteralElementLike | undefined {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return undefined;
  return obj.properties.find((p) => p.name?.getText() === name);
}

const unwrapAwait = (e: ts.Expression | undefined) => (e && ts.isAwaitExpression(e) ? e.expression : e);

export function trashListViolations(text: string): string[] {
  const file = ts.createSourceFile('trash-content.ts', text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const list = findFunction(file, 'listTrashPage');
  const walk = findFunction(file, 'authorizedTrashPage');
  if (!list?.body) out.push('listTrashPage not found');
  if (!walk?.body) out.push('authorizedTrashPage not found');
  if (out.length) return out;

  // listTrashPage: `const page = await authorizedTrashPage(deps, spaceId, userId, pagination);
  //                 return attachTrashContent(deps.db, page, spaceId, pagination);`
  for (const name of ['filterAccessiblePageIds', 'getDeletedPagesInSpace']) {
    if (calls(list!.body!, name).length) out.push(`listTrashPage calls ${name}: the walk is the only list read and access decision`);
  }
  const params = list!.parameters.map((p) => p.name.getText()).join();
  const [first, second, ...rest] = list!.body!.statements;
  const decl = first && ts.isVariableStatement(first) && first.declarationList.declarations.length === 1 ? first.declarationList.declarations[0] : undefined;
  const walkCall = unwrapAwait(decl?.initializer);
  const walked =
    !!decl &&
    ts.isIdentifier(decl.name) &&
    !!walkCall &&
    ts.isCallExpression(walkCall) &&
    walkCall.expression.getText() === 'authorizedTrashPage' &&
    walkCall.arguments.map((a) => a.getText()).join() === params;
  if (!walked) out.push('listTrashPage must first walk: const page = await authorizedTrashPage(deps, spaceId, userId, pagination)');
  const ret = second && ts.isReturnStatement(second) ? unwrapAwait(second.expression) : undefined;
  const attached =
    walked &&
    rest.length === 0 &&
    !!ret &&
    ts.isCallExpression(ret) &&
    ret.expression.getText() === 'attachTrashContent' &&
    ret.arguments.map((a) => a.getText()).join() === `deps.db,${(decl!.name as ts.Identifier).text},spaceId,pagination`;
  if (!attached) out.push("listTrashPage must then return attachTrashContent(deps.db, <the walk's result>, spaceId, pagination)");

  // authorizedTrashPage: one authorizedKeysetPage, its fetchWindow the one repo read, its gate the one access decision.
  const keyset = calls(walk!.body!, 'authorizedKeysetPage');
  const filters = calls(walk!.body!, 'filterAccessiblePageIds');
  const reads = calls(walk!.body!, 'getDeletedPagesInSpace');
  if (keyset.length !== 1) out.push(`expected one authorizedKeysetPage call, found ${keyset.length}`);
  if (filters.length !== 1) out.push(`expected one filterAccessiblePageIds call in authorizedTrashPage, found ${filters.length}`);
  if (reads.length !== 1) out.push(`expected one getDeletedPagesInSpace call in authorizedTrashPage, found ${reads.length}`);
  if (out.length) return out;
  const opts = keyset[0].arguments[0];
  const gate = prop(opts, 'gate');
  const fetchWindow = prop(opts, 'fetchWindow');
  const within = (outer: ts.Node | undefined, inner: ts.Node) => !!outer && inner.getStart() >= outer.getStart() && inner.getEnd() <= outer.getEnd();
  if (!within(fetchWindow, reads[0])) out.push('getDeletedPagesInSpace must be read in the walk\'s fetchWindow');
  if (!within(gate, filters[0])) out.push('filterAccessiblePageIds must be the walk\'s gate');
  // The gate's `allowed` is exactly what the filter returned: `const ids = await …filterAccessiblePageIds(…)` → `allowed: new Set(ids)`.
  const filterDecl = filters[0].parent?.parent;
  const bound = filterDecl && ts.isAwaitExpression(filters[0].parent) && ts.isVariableDeclaration(filterDecl) && ts.isIdentifier(filterDecl.name) ? filterDecl.name.text : undefined;
  let allowedOk = false;
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAssignment(n) && n.name.getText() === 'allowed' && bound) {
      allowedOk = n.initializer.getText() === `new Set(${bound})`;
    }
    ts.forEachChild(n, visit);
  };
  if (gate) visit(gate);
  if (!allowedOk) out.push("the gate's allowed set must be exactly the filter's result: allowed: new Set(<filterAccessiblePageIds result>)");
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
  const trash = readFileSync(TRASH_CONTENT, 'utf8');

  it('PageRepo.getDeletedPagesInSpace selects no content', () => {
    expect(trashRepoViolations(repo)).toEqual([]);
  });

  it('PageService.getDeletedSpacePages is exactly return listTrashPage(…) with its own arguments', () => {
    expect(trashServiceViolations(service)).toEqual([]);
  });

  it('listTrashPage walks the viewable rows (repo windows through the access gate), then attaches content', () => {
    expect(trashListViolations(trash)).toEqual([]);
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

    it('the service restoring the upstream body, re-adding a post-filter, dropping the call, discarding its result, or changing its arguments', () => {
      const { method } = findMethod(service, 'PageService', 'getDeletedSpacePages');
      const body = method!.body!.getText();
      const call = body.slice(body.indexOf('listTrashPage('), body.lastIndexOf(';'));
      const withBody = (b: string) => {
        const mutated = service.replace(body, b);
        expect(mutated).not.toBe(service);
        return trashServiceViolations(mutated).join('\n');
      };
      const upstream = `{
    let result = await this.pageRepo.getDeletedPagesInSpace(spaceId, pagination);
    result = await attachTrashContent(this.db, result, spaceId, pagination);
    if (result.items.length > 0) {
      const pageIds = result.items.map((p) => p.id);
      const accessibleIds = await this.pagePermissionRepo.filterAccessiblePageIds({ pageIds, userId, spaceId });
      const accessibleSet = new Set(accessibleIds);
      result.items = result.items.filter((p) => accessibleSet.has(p.id));
    }
    return result;
  }`;
      expect(withBody(upstream)).toMatch(/calls getDeletedPagesInSpace[\s\S]*must be exactly/);
      const postFilter = `{
    const result = await ${call};
    const ok = new Set(await this.pagePermissionRepo.filterAccessiblePageIds({ pageIds: result.items.map((p) => p.id), userId, spaceId }));
    result.items = result.items.filter((p) => ok.has(p.id));
    return result;
  }`;
      expect(withBody(postFilter)).toMatch(/calls filterAccessiblePageIds[\s\S]*must be exactly/);
      expect(withBody('{\n    return this.pageRepo.getDeletedPagesInSpace(spaceId, pagination);\n  }')).toMatch(/must be exactly/);
      expect(withBody(`{\n    await ${call};\n    return { items: [], meta: {} } as never;\n  }`)).toMatch(/must be exactly/);
      expect(withBody(body.replace(/pagination,\s*\)/, '{ ...pagination, limit: 100 },\n    )'))).toMatch(/must be exactly/);
      expect(withBody(body.replace('pagePermissionRepo: this.pagePermissionRepo', 'pagePermissionRepo: this.otherRepo'))).toMatch(/must be exactly/);
      expect(trashServiceViolations('class PageService {}')).toHaveLength(1);
    });

    it('listTrashPage attaching content before the walk, discarding the walk, post-filtering, or a gate that ignores the filter', () => {
      const mutate = (from: string | RegExp, to: string) => {
        const mutated = trash.replace(from, to);
        expect(mutated).not.toBe(trash);
        return trashListViolations(mutated).join('\n');
      };
      const walkLine = '  const page = await authorizedTrashPage(deps, spaceId, userId, pagination);\n';
      const attachLine = '  return attachTrashContent(deps.db, page, spaceId, pagination);\n';
      expect(trash).toContain(walkLine + attachLine);
      // Content first, then the walk over its output.
      expect(
        mutate(
          walkLine + attachLine,
          '  const page = await attachTrashContent(deps.db, await deps.pageRepo.getDeletedPagesInSpace(spaceId, pagination), spaceId, pagination);\n' +
            '  return authorizedTrashPage(deps, spaceId, userId, pagination) as never;\n',
        ),
      ).toMatch(/calls getDeletedPagesInSpace[\s\S]*must first walk/);
      // The walk called, its result discarded: content attached to the unfiltered repo page.
      expect(
        mutate(
          attachLine,
          '  return attachTrashContent(deps.db, await deps.pageRepo.getDeletedPagesInSpace(spaceId, pagination), spaceId, pagination);\n',
        ),
      ).toMatch(/calls getDeletedPagesInSpace[\s\S]*must then return/);
      expect(mutate(attachLine, '  return attachTrashContent(deps.db, other, spaceId, pagination);\n')).toMatch(/must then return/);
      // A post-filter added after the walk.
      expect(
        mutate(
          attachLine,
          '  const ok = await deps.pagePermissionRepo.filterAccessiblePageIds({ pageIds: page.items.map((p) => p.id), userId, spaceId });\n' +
            attachLine,
        ),
      ).toMatch(/calls filterAccessiblePageIds[\s\S]*must then return/);
      // A gate that lets every row through.
      expect(mutate('allowed: new Set(ids)', 'allowed: new Set(rows.map((r) => r.id))')).toMatch(/allowed set must be exactly/);
      // The access call moved out of the gate (e.g. into fetchWindow), the gate allowing all.
      expect(mutate(/const ids = await deps\.pagePermissionRepo\.filterAccessiblePageIds/, 'const ids = rows.map((r) => r.id); void deps.pagePermissionRepo.filterAccessiblePageIds')).toMatch(
        /allowed set must be exactly/,
      );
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
