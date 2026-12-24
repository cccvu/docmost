/**
 * CCC — NOT upstream Docmost code. Issue #133, ADR 0035
 * (super-repo `docs/adr/0035-docmost-ee-authentication-unsupported.md`).
 *
 * Docmost EE login (SSO, LDAP, MFA) is unsupported in every mode, and the server refuses to boot when EE
 * code is present (`apps/server/src/authz/mode/enterprise-code.ts`). This constant keeps the EE login UI
 * (the invite page's `<SsoLogin/>`, the `/login/mfa` routes) unreachable; the EE code stays untouched.
 *
 * To re-enable EE login, see the decision record referenced above.
 */
export function isEnterpriseLoginEnabled(): boolean {
  return false;
}
