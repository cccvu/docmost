/**
 * AGPL-3.0 §13: the Corresponding Source offer (wiki-v2 #973). This program is a modified Docmost served over a
 * network, so every surface a user interacts with offers this link (the account menu, and the footer of the sign-in,
 * landing, shared and error pages; `components/source-code-link.tsx`).
 *
 * It must point at the PUBLIC fork. The super-repo that pins it is private (a public 404), so it is never the target.
 * The link names the `wiki-v2` branch: every released pin is a commit on that branch (the release invariant in
 * `UPSTREAM_MODIFICATIONS.md` §11 and `NOTICE`), so the branch reaches the source a release runs.
 */
export const SOURCE_CODE_URL = "https://github.com/cccvu/docmost/tree/wiki-v2";
