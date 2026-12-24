/**
 * Fitness function: the PDP's `locked` permission is read only through `tryCheckBulk`.
 *
 * `locked=false` RELAXES access (the engine then falls back to the space role), so `locked` is the one permission
 * where the fail-closed client's failure value (`false`) grants instead of denies. `check` and `checkBulk` turn a
 * failed call into `false`; `tryCheckBulk` reports it as `null`, which the callers answer as a retryable 503 or as
 * "unknown". This scans every non-spec server source with the TypeScript AST (comments do not count) and fails when:
 *   - the string literal `'locked'` appears in a file, or a count, that the allowlist below does not record;
 *   - an allowlisted file calls `check(` or `checkBulk(` at all (a value can flow to it through a variable, so the
 *     whole file is held to `tryCheckBulk`), or never calls `tryCheckBulk`.
 * A new reader of `locked` uses `tryCheckBulk`, treats `null` as unknown, and is added here.
 *
 * Run in CI via the `docmost-authz` job's jest roots (`src/authz`).
 */
import { readdirSync, readFileSync } from 'fs';
import { join, relative, resolve, sep } from 'path';
import * as ts from 'typescript';

const SRC_ROOT = resolve(__dirname, '..', '..');
const PERMISSION = 'locked';
const REPO = 'authz/pdp-page-permission.repo.ts';
const REVALIDATOR = 'authz/live-access/live-access.revalidator.ts';

/** Every file that may name `locked`, and how many times. */
const ALLOWED: Record<string, number> = {
  [REPO]: 1, // canUserEditPage's batch item
  [REVALIDATOR]: 2, // the CheckSet item and its result key
};
/** The fail-closed client methods: a failure reads as `false`, which for `locked` is "unrestricted". */
const FAIL_CLOSED = new Set(['check', 'checkBulk']);
const TRY = 'tryCheckBulk';

const walk = (dir: string, out: string[]): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!['node_modules', '__fixtures__', 'ee'].includes(entry.name)) walk(full, out);
    } else if (/\.ts$/.test(entry.name) && !/\.(spec|testkit|d)\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
};

type Finding = { file: string; why: string };

function calleeName(node: ts.CallExpression): string {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return '';
}

function findings(files: Map<string, string>): Finding[] {
  const found: Finding[] = [];
  const counts: Record<string, number> = {};
  for (const [rel, text] of files) {
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const allowlisted = Object.prototype.hasOwnProperty.call(ALLOWED, rel);
    let callsTry = false;
    const visit = (node: ts.Node): void => {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === PERMISSION) {
        counts[rel] = (counts[rel] ?? 0) + 1;
        if (!allowlisted) found.push({ file: rel, why: `names '${PERMISSION}'` });
      }
      if (allowlisted && ts.isCallExpression(node)) {
        const name = calleeName(node);
        if (FAIL_CLOSED.has(name)) found.push({ file: rel, why: `calls ${name}` });
        if (name === TRY) callsTry = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (allowlisted && !callsTry) found.push({ file: rel, why: `never calls ${TRY}` });
  }
  for (const [rel, n] of Object.entries(ALLOWED)) {
    const seen = counts[rel] ?? 0;
    if (seen !== n) found.push({ file: rel, why: `names '${PERMISSION}' ${seen} times, recorded ${n}` });
  }
  return found;
}

const serverSources = (): Map<string, string> =>
  new Map(walk(SRC_ROOT, []).map((f) => [relative(SRC_ROOT, f).split(sep).join('/'), readFileSync(f, 'utf8')]));

describe(`the PDP's '${PERMISSION}' permission is read only through ${TRY}`, () => {
  const real = serverSources();

  it('no server source breaks the rules', () => {
    expect(findings(real)).toEqual([]);
  });

  it('is not vacuous: the allowlisted files exist, name the permission and call tryCheckBulk', () => {
    expect(real.size).toBeGreaterThan(500);
    for (const f of Object.keys(ALLOWED)) expect([f, real.has(f)]).toEqual([f, true]);
    expect(real.get(REPO)).toContain(`{ permission: '${PERMISSION}', resourceType: 'page', resourceId: pageId }`);
    expect(real.get(REPO)).toContain('this.authz.tryCheckBulk(');
    expect(real.get(REVALIDATOR)).toContain('authz.tryCheckBulk(');
  });

  it(`flags a new file naming '${PERMISSION}' and a fail-closed call carrying it, but not a comment`, () => {
    const newFile = new Map(real);
    newFile.set('authz/other.ts', `const items = [{ permission: '${PERMISSION}', resourceType: 'page', resourceId: id }];`);
    expect(findings(newFile)).toEqual([{ file: 'authz/other.ts', why: `names '${PERMISSION}'` }]);

    const failClosed = new Map(real);
    failClosed.set(
      REPO,
      `${real.get(REPO)}\nconst r = await this.authz.checkBulk(s, [{ permission: '${PERMISSION}', resourceType: 'page', resourceId: id }]);`,
    );
    expect(findings(failClosed)).toEqual([
      { file: REPO, why: 'calls checkBulk' },
      { file: REPO, why: `names '${PERMISSION}' 2 times, recorded 1` },
    ]);

    const pointCheck = new Map(real);
    pointCheck.set(REVALIDATOR, `${real.get(REVALIDATOR)}\nconst ok = await authz.check(s, 'view', 'page', id);`);
    expect(findings(pointCheck)).toEqual([{ file: REVALIDATOR, why: 'calls check' }]);

    const swapped = new Map(real);
    swapped.set(REPO, real.get(REPO)!.split('tryCheckBulk(').join('checkBulk('));
    expect(findings(swapped)).toEqual(
      expect.arrayContaining([
        { file: REPO, why: 'calls checkBulk' },
        { file: REPO, why: `never calls ${TRY}` },
      ]),
    );

    const commented = new Map(real);
    commented.set('authz/other.ts', `// the PDP's '${PERMISSION}' permission\nexport const x = 1;`);
    expect(findings(commented)).toEqual([]);
  });
});
