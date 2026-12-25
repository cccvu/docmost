// @vitest-environment node
// Fork-owned test. In remote mode the server refuses, and records, any `/users/update` body that names `name` or
// `email`, even unchanged. So only the account name form may send either (its remote-mode field is read-only);
// a preference or settings caller that sent one would fail and leave a refusal record. This pins every
// `updateUser(` caller and what its argument can carry, so a new caller or a changed payload forces a review.
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";

const SRC = fileURLToPath(new URL("../../../", import.meta.url));
const IDENTITY_KEYS = new Set(["name", "email"]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.tsx?$/.test(entry) && !/\.(test|spec)\.tsx?$/.test(entry) && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/** `{a,b}` for an object literal with plain keys, `{[expr]}` for a computed key, `<text>` for anything else. */
function payloadShape(arg: ts.Expression | undefined, sf: ts.SourceFile): string {
  while (arg && (ts.isParenthesizedExpression(arg) || ts.isAsExpression(arg))) arg = arg.expression;
  if (!arg) return "<none>";
  if (!ts.isObjectLiteralExpression(arg)) return `<${arg.getText(sf)}>`;
  const keys = arg.properties.map((p) => {
    if (ts.isSpreadAssignment(p)) return `...${p.expression.getText(sf)}`;
    const name = p.name;
    if (!name) return "?";
    if (ts.isComputedPropertyName(name)) return `[${name.expression.getText(sf)}]`;
    return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : name.getText(sf);
  });
  return `{${keys.join(",")}}`;
}

/** The callee of a call (`updateUser(…)`, `x.updateUser(…)`), an import binding, or the function's own declaration. */
function isCalleeOrDeclaration(id: ts.Identifier): boolean {
  const p = id.parent;
  if (ts.isCallExpression(p) && p.expression === id) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === id && ts.isCallExpression(p.parent) && p.parent.expression === p) {
    return true;
  }
  return ts.isImportSpecifier(p) || (ts.isFunctionDeclaration(p) && p.name === id);
}

export function scanUpdateUserCalls(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      if (name === "updateUser") found.push(`${file}: ${payloadShape(node.arguments[0], sf)}`);
    }
    // An aliased import would hide its calls from the name match above.
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === "updateUser" && node.propertyName) {
      found.push(`${file}: aliased import as ${node.name.text}`);
    }
    // `updateUser` passed by reference (`mutationFn: updateUser`, a re-export) would hide its payload too.
    if (ts.isIdentifier(node) && node.text === "updateUser" && !isCalleeOrDeclaration(node)) {
      found.push(`${file}: reference ${node.parent.getText(sf)}`);
    }
    if (ts.isStringLiteralLike(node) && node.text.includes("/users/update")) found.push(`${file}: "${node.text}"`);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const scan = () =>
  sourceFiles(SRC)
    .flatMap((full) => scanUpdateUserCalls(relative(SRC, full).split(sep).join("/"), readFileSync(full, "utf8")))
    .sort();

describe("only the account name form sends name or email to /users/update", () => {
  it("pins every updateUser caller and the keys its payload can carry", () => {
    expect(scan()).toEqual([
      "features/user/components/account-name-form.tsx: <data>",
      "features/user/components/fixed-toolbar-pref.tsx: {editorToolbar}",
      "features/user/components/notification-pref.tsx: {[dtoField]}",
      "features/user/components/page-state-pref.tsx: {pageEditMode}",
      "features/user/components/page-width-pref.tsx: {fullPageWidth}",
      "features/user/hooks/use-save-account-language.ts: {locale}",
      'features/user/services/user-service.ts: "/users/update"',
    ]);
  });

  it("no caller but the name form names name or email; the notification toggles' computed key is a fixed list", () => {
    const named = scan().filter((s) => {
      const keys = s.match(/: \{(.*)\}$/)?.[1].split(",") ?? [];
      return keys.some((k) => IDENTITY_KEYS.has(k));
    });
    expect(named).toEqual([]);
    const notif = readFileSync(join(SRC, "features/user/components/notification-pref.tsx"), "utf8");
    const fields = [...notif.matchAll(/dtoField:\s*"(\w+)"/g)].map((m) => m[1]);
    expect(fields).toEqual([
      "notificationPageUpdates",
      "notificationPageUserMention",
      "notificationCommentUserMention",
      "notificationCommentCreated",
      "notificationCommentResolved",
    ]);
  });

  it("the scanner sees the shapes a new caller could take (meta-guard)", () => {
    const s = (src: string) => scanUpdateUserCalls("probe.ts", src);
    expect(s(`updateUser({ name: n, locale: l });`)).toEqual(["probe.ts: {name,locale}"]);
    expect(s(`await svc.updateUser({ "email": e } as any);`)).toEqual(["probe.ts: {email}"]);
    expect(s(`updateUser({ ...prefs });`)).toEqual(["probe.ts: {...prefs}"]);
    expect(s(`updateUser(values);`)).toEqual(["probe.ts: <values>"]);
    expect(s(`import { updateUser as save } from "x";`)).toEqual(["probe.ts: aliased import as save"]);
    expect(s(`api.post("/users/update", body);`)).toEqual(['probe.ts: "/users/update"']);
    expect(s(`useMutation({ mutationFn: updateUser });`)).toEqual(["probe.ts: reference mutationFn: updateUser"]);
    expect(s(`export { updateUser } from "x";`)).toEqual(["probe.ts: reference updateUser"]);
    expect(s(`import { updateUser } from "x"; export async function updateUser() {}`)).toEqual([]);
    expect(s(`updateWorkspace({ name: n });`)).toEqual([]);
  });
});
