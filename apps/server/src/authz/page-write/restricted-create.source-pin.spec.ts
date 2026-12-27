import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { PENDING_CREATE_PERMISSIONS } from './create-response';

/**
 * SOURCE PIN — the tail of upstream's `PageController.create` that `RestrictedCreateInterceptor` stands in for.
 *
 * On a pending restricted create (the view check's 403), and on any create that recorded its commit (the view check's
 * 503: the PDP could not answer), the interceptor turns the handler's error into the answer the handler would have
 * given, so it relies on the handler (unedited upstream code) running, right after `this.pageService.create(…)`:
 *   1. the view check, `validateCanViewWithPermissions(page, user)`, destructured to `{ canEdit, hasRestriction }`, with
 *      nothing in between that could throw a 403 or 503 of its own (the interceptor would mask it);
 *   2. `const permissions = { canEdit, hasRestriction }`, then the `page.created` audit row, its argument the same
 *      literal `pageCreatedAudit` returns (the interceptor writes that row in its place; the error skips it);
 *   3. every return after that answering `{ ...page, …, permissions }` (what `pendingCreateBody` mirrors).
 * An upstream bump that changes any of this reds here: re-read the handler, re-sync the interceptor, then this pin.
 * The anti-vacuity block runs the same checker over mutated copies and requires each to go red.
 */
const CONTROLLER = join(__dirname, '..', '..', 'core', 'page', 'page.controller.ts');
const BUILDER = join(__dirname, 'create-response.ts');

const squash = (s: string) => s.replace(/\s+/g, '').replace(/,([}\])])/g, '$1');

function findMethod(file: ts.SourceFile, cls: string, name: string): ts.MethodDeclaration | undefined {
  let found: ts.MethodDeclaration | undefined;
  const visit = (n: ts.Node) => {
    if (ts.isClassDeclaration(n) && n.name?.text === cls) {
      for (const m of n.members) if (ts.isMethodDeclaration(m) && m.name.getText(file) === name) found = m;
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return found;
}

function collect<T extends ts.Node>(root: ts.Node, pick: (n: ts.Node) => n is T): T[] {
  const out: T[] = [];
  const visit = (n: ts.Node) => {
    if (pick(n)) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

/** The object literal `pageCreatedAudit` returns in `text`, squashed (undefined when absent). */
export function builderAuditLiteral(text: string): string | undefined {
  const file = ts.createSourceFile('create-response.ts', text, ts.ScriptTarget.Latest, true);
  const fn = file.statements.find(
    (st): st is ts.FunctionDeclaration => ts.isFunctionDeclaration(st) && st.name?.text === 'pageCreatedAudit',
  );
  const ret = fn?.body?.statements.length === 1 ? fn.body.statements[0] : undefined;
  if (!ret || !ts.isReturnStatement(ret) || !ret.expression) return undefined;
  let obj: ts.Expression = ret.expression;
  while (ts.isParenthesizedExpression(obj)) obj = obj.expression;
  return ts.isObjectLiteralExpression(obj) && obj.properties.length > 0 ? squash(obj.getText(file)) : undefined;
}

/**
 * Every violation of the interceptor's assumptions in `PageController.create` of `text`, against the audit builder in
 * `builderText` (empty = still holds).
 */
export function createTailViolations(text: string, builderText: string): string[] {
  const auditPayload = builderAuditLiteral(builderText);
  if (!auditPayload) return ['pageCreatedAudit no longer returns one object literal: re-sync this pin'];
  const file = ts.createSourceFile('page.controller.ts', text, ts.ScriptTarget.Latest, true);
  const method = findMethod(file, 'PageController', 'create');
  if (!method?.body) return ['PageController.create not found: upstream renamed or moved it; re-sync RestrictedCreateInterceptor'];
  const stmts = [...method.body.statements];
  const at = (pred: (s: string) => boolean) => stmts.findIndex((st) => pred(squash(st.getText(file))));
  const out: string[] = [];

  const create = at((s) => s.includes('awaitthis.pageService.create('));
  if (create < 0) return ['no top-level `await this.pageService.create(…)` statement in PageController.create'];

  const view = stmts[create + 1];
  if (
    !view ||
    squash(view.getText(file)) !==
      'const{canEdit,hasRestriction}=awaitthis.pageAccessService.validateCanViewWithPermissions(page,user);'
  ) {
    out.push('the statement right after the create is not `const { canEdit, hasRestriction } = await …validateCanViewWithPermissions(page, user)`');
  }
  const perms = stmts[create + 2];
  if (!perms || squash(perms.getText(file)) !== 'constpermissions={canEdit,hasRestriction};') {
    out.push('the view check is not followed by `const permissions = { canEdit, hasRestriction }`');
  }
  const audit = stmts[create + 3];
  const auditCall = audit && ts.isExpressionStatement(audit) ? audit.expression : undefined;
  if (
    !auditCall ||
    !ts.isCallExpression(auditCall) ||
    squash(auditCall.expression.getText(file)) !== 'this.auditService.log' ||
    auditCall.arguments.length !== 1 ||
    squash(auditCall.arguments[0].getText(file)) !== auditPayload
  ) {
    out.push('the statement after `permissions` is not the `page.created` audit row `pageCreatedAudit` builds');
  }

  const tail = stmts.slice(create + 4);
  const returns = tail.flatMap((st) => collect(st, ts.isReturnStatement));
  const last = stmts[stmts.length - 1];
  if (!last || !ts.isReturnStatement(last) || squash(last.getText(file)) !== 'return{...page,permissions};') {
    out.push('PageController.create no longer ends with `return { ...page, permissions }`');
  }
  for (const r of returns) {
    const obj = r.expression;
    const ok =
      !!obj &&
      ts.isObjectLiteralExpression(obj) &&
      ts.isSpreadAssignment(obj.properties[0]) &&
      obj.properties[0].expression.getText(file) === 'page' &&
      obj.properties.some((p) => ts.isShorthandPropertyAssignment(p) && p.name.text === 'permissions');
    if (!ok) out.push(`a return after the audit does not answer \`{ ...page, …, permissions }\`: ${squash(r.getText(file))}`);
  }
  return out;
}

describe('RestrictedCreateInterceptor source pin — PageController.create runs view check → audit → { ...page, permissions }', () => {
  const source = readFileSync(CONTROLLER, 'utf8');
  const builder = readFileSync(BUILDER, 'utf8');

  it('holds on the current upstream handler', () => {
    expect(createTailViolations(source, builder)).toEqual([]);
  });

  it('compares two real literals: the builder returns the page.created row', () => {
    const literal = builderAuditLiteral(builder);
    expect(literal).toContain('event:AuditEvent.PAGE_CREATED');
    expect(literal).toContain('resourceId:page.id');
    expect(literal).toContain('changes:{after:{title:getPageTitle(page.title)');
  });

  it('the pending body carries exactly the keys the handler destructures from the view check', () => {
    expect(Object.keys(PENDING_CREATE_PERMISSIONS).sort()).toEqual(['canEdit', 'hasRestriction']);
  });

  describe('anti-vacuity: each mutation of the real handler goes red', () => {
    const viewLine = /const \{ canEdit, hasRestriction \} =\s*await this\.pageAccessService\.validateCanViewWithPermissions\(page, user\);/;
    const auditStart = 'this.auditService.log({\n      event: AuditEvent.PAGE_CREATED,';
    // Other handlers share these lines: every mutation is applied to the create handler's own text only.
    const from = source.indexOf("@Post('create')");
    const to = source.indexOf('@HttpCode', from);
    const inCreate = (s: string, edit: (handler: string) => string) => s.slice(0, from) + edit(s.slice(from, to)) + s.slice(to);
    const handler = source.slice(from, to);

    it('fixtures match the create handler (so each mutation below really changes it)', () => {
      expect(from).toBeGreaterThan(0);
      expect(to).toBeGreaterThan(from);
      expect(handler).toMatch(viewLine);
      expect(handler).toContain(auditStart);
      expect(handler).toContain('return { ...page, permissions };');
      expect(handler).toContain('return { ...page, content: contentOutput, permissions };');
    });

    it.each<[string, (h: string) => string]>([
      ['a statement between the create and the view check', (h) =>
        h.replace(viewLine, (m) => `await this.pageAccessService.validateCanEdit(page, user);\n    ${m}`)],
      ['the view check dropped', (h) => h.replace(viewLine, 'const canEdit = true, hasRestriction = false;')],
      ['the audit moved before the view check', (h) => {
        const i = h.indexOf(auditStart);
        const end = h.indexOf('});', i) + 3;
        const audit = h.slice(i, end);
        return (h.slice(0, i) + h.slice(end)).replace(viewLine, (m) => `${audit}\n    ${m}`);
      }],
      ['a different audit event', (h) => h.replace(auditStart, auditStart.replace('PAGE_CREATED', 'PAGE_UPDATED'))],
      ['a changed audit payload', (h) => h.replace('resourceId: page.id,\n      spaceId: page.spaceId,', 'resourceId: page.id,')],
      ['a final return without permissions', (h) => h.replace('return { ...page, permissions };', 'return { ...page };')],
      ['a format-echo return without the page spread', (h) =>
        h.replace('return { ...page, content: contentOutput, permissions };', 'return { content: contentOutput, permissions };')],
      ['the handler renamed', (h) => h.replace('async create(', 'async createPage(')],
    ])('%s', (_name, mutate) => {
      const mutated = inCreate(source, mutate);
      expect(mutated).not.toBe(source);
      expect(createTailViolations(mutated, builder).length).toBeGreaterThan(0);
    });

    it.each<[string, (b: string) => string]>([
      ['a builder key changed', (b) => b.replace('resourceId: page.id,', 'resourceId: page.spaceId,')],
      ['a builder field dropped', (b) => b.replace('        spaceId: page.spaceId,\n      },', '      },')],
      ['the builder renamed', (b) => b.replace('function pageCreatedAudit(', 'function auditPageCreated(')],
    ])('%s', (_name, mutate) => {
      const mutated = mutate(builder);
      expect(mutated).not.toBe(builder);
      expect(createTailViolations(source, mutated).length).toBeGreaterThan(0);
    });
  });
});
