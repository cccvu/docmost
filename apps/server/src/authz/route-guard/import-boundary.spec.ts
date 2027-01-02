import { join, resolve, sep } from 'path';
import {
  classifySpecifier,
  scanImportEdges,
  scanSource,
  type ImportEdge,
} from './import-boundary-scan';

/**
 * Fork-independence import-boundary FITNESS TEST — NOT upstream Docmost code (GitHub #172, epic #157, ADR 0014).
 *
 * The import-graph complement to `scripts/check-upstream-boundary.sh` (which is file-diff level and blind to
 * imports). It parses every `apps/server/src/**` source (see import-boundary-scan.ts) and enforces the three
 * fork-internal invariants that keep the fork independently buildable and upgrade-able:
 *
 *   (2) NO CCC-owned code (authz/, service-bridge/, editor-compat/) imports `apps/server/src/ee/` — the
 *       closed EE gitlink (CLAUDE.md hard-rule #1). Upstream Docmost imports `ee/` pervasively (mfa, api-key,
 *       licence, typesense, imports…) — that is Docmost's own EE integration, out of scope here. A local
 *       *init* of the empty gitlink is NOT a tracked diff (the gitlink commit is unchanged), so
 *       `check-upstream-boundary.sh` cannot see it; the engine refuses to boot instead when `ee/` holds
 *       anything (`authz/mode/enterprise-code.ts`, #133). This rule keeps OUR code decoupled from the closed EE.
 *   (4) NO relative import escapes the fork root (`docmost/`) — a `../…/services/…` climb RESOLVES in a super
 *       checkout (docmost/ is a subdir there) so it passes the fork build yet breaks a standalone clone. This
 *       is the real "fork depends on the super repo"; the AGPL out-of-process direction (services ↛ docmost)
 *       is enforced by the platform's agpl-import-boundary.spec.ts.
 *   (3) NO upstream-owned file imports `authz/**`/`service-bridge/**` except the enumerated DI/composition
 *       seams. CCC integration must enter upstream ONLY at those seams; a new upstream importer is exactly the
 *       hidden coupling the text check misses when the edit hides inside an already-documented seam file.
 *
 * The rule-3 seam allowlist is kept IN the fork (not parsed from the super's UPSTREAM_MODIFICATIONS.md) to
 * preserve fork independence — a third party auditing only the fork gets the whole check. A new legitimate
 * seam updates BOTH this Set and its UPSTREAM_MODIFICATIONS.md heading (deliberate defense-in-depth), and the
 * ledger-equivalence below reds on a STALE entry too, forcing hygiene.
 *
 * Limitations (documented, accepted — each fails CLOSED):
 *   - Classification is by resolved path prefix / specifier text, not full module resolution — indirection
 *     (a re-export barrel that launders an ee/escape import) is not followed, but the direct edge is caught
 *     and over-reporting is the safe direction.
 *   - Rule 3 keys on FILE-level upstream/CCC ownership (path prefix), not per-symbol; an upstream file may not
 *     import authz/service-bridge at all unless it is a listed seam, which is stricter than "only the seam
 *     symbol", i.e. fail-closed.
 */

// apps/server/src (this spec lives at apps/server/src/authz/route-guard/).
const SRC_ROOT = resolve(__dirname, '..', '..');

// CCC-owned server subtrees (first-class CCC code — free to import each other; rule 3 does NOT apply to them).
const CCC_PREFIXES = ['authz', 'service-bridge', 'editor-compat'];

// The ONLY upstream-owned files permitted to import authz/** or service-bridge/** — the documented
// DI/composition seams (each cross-referenced to its UPSTREAM_MODIFICATIONS.md heading). Paths are relative
// to SRC_ROOT, POSIX-separated. Keep in lockstep with UPSTREAM_MODIFICATIONS.md.
const SEAM_ALLOWLIST = new Set<string>([
  'database/database.module.ts', // seam #1 — the DI rebind (AuthzModule + mode/repo-providers) + the jsonb serializer (page-write/jsonb-number-budget, #1493)
  'app.module.ts', // seam #4 — CollabDisconnectModule + ConditionalPageModule + CommentResolutionModule (#615) + PlatformAuditModule + PlatformAuthorizationGuard + PublicSurfaceThrottlerGuard (#29) + ResponseHeadersModule + TrustedIpModule + RemoteNativeRefusalInterceptor (#502, #598, #636) + RemoteStepUpInterceptor (wiki-v2 #713) + PageDeleteModule + RemotePurgeInterceptor (#636) + PageExportModule (wiki-v2 #1368)
  'core/search/search.module.ts', // seam #5 — PDP-gated search provider
  'integrations/static/static.module.ts', // seam #86 — client capability injection (NATIVE_AUTH_ENABLED, reads authz mode)
  'core/auth/auth.controller.ts', // seam #87 — NativeAuthModeGuard + @SessionScopedRoute() allowlist (collab-token/logout); + #310 session-cookie set/clear via authz/session-cookie
  'core/workspace/controllers/workspace.controller.ts', // seam #87/#88 — native-auth gate on the session-mint route; + #310 session-cookie set/clear
  'core/auth/strategies/jwt.strategy.ts', // seam #310 — reads the session cookie under its resolved (__Host-) name via authz/session-cookie
  'ws/ws.service.ts', // seam #197 (#716) — realtime page-event recipients degrade a PDP outage to no one; client tree events relay only if the sender may edit the page, and page events reach the room only for an open lineage (authz/ws-connection)
  'ws/ws.module.ts', // seam #387 — registers RealtimePageEvents, WsService's relay and recipient decisions (authz/ws-connection)
  'ws/ws.gateway.ts', // seam #161 (#310, #455, #716, #830, wiki-v2 #655) — handshake cookie (authz/session-cookie), connect liveness + PDP-outage space-room degrade + REALTIME_GATEWAY_OPTIONS (authz/ws-connection), handshake origin check (authz/origin-check)
  'collaboration/collaboration.gateway.ts', // seam #3f — account-disable force-disconnect delegates to authz/collab/disconnect-user-connections (importless predicate, unit-testable outside lib0 ESM) (#455); seam #3h — the collab update guard extension, first in extensions (authz/collab-ingress, #781); the #790 socket bounds: Hocuspocus's pending-document and pre-auth queue options (authz/collab-ingress/limits), and the injected CollabSocketBounds (authz/collab-ingress/socket-bounds, #810), whose open() wires every socket on both paths (the outbound buffer bound on the socket Hocuspocus writes to, the `page.<uuid>` frame check with the per-socket document and Auth-frame budgets before RedisSync or Hocuspocus reads a frame, and the Hocuspocus 4.x keepalive whose pongs touch() the connection) and whose per-user connection cap extension the gateway registers, as it registers the authentication extension through its quietAuthRefusals wrapper (4xx refusals logged rate-limited, #810); wiki-v2 #919 — binds its Hocuspocus instance to the bounds' drain flag and runs the one collab drain (shutdown and quiesce) via authz/collab-ingress/collab-quiesce; wiki-v2 #999 — after RedisSync is configured, hands it to the update guard extension's setTableSequencerLease (authz/collab-ingress: the table sequencer pads only on the document's lease holder); wiki-v2 #724 — the RedisSync seed client's options and error log via authz/redis/redis-client-hardening, closed once RedisSync has duplicated it
  'collaboration/collaboration.handler.ts', // seam #2 — the conditional content write compares the live digest via authz/page-write/doc-version (memoized stable-hash, #282/#716) and builds a content operation via authz/page-write/replace-update (#716; preliminary Yjs types, a replace under a client id of its own, #731; the #731 F4 digest warm-up via doc-version); flushPageContent waits for every pending store via authz/page-write/settle-drain (#790: Hocuspocus 4.x hides a store queued behind another), then reads authz/page-write/store-failure-registry (#390) and the memoized digest; the keyed content write checks/records via authz/page-write/write-idem (#429); a direct write's first store, which Hocuspocus 4.x's transact no longer runs, via authz/page-write/direct-store (#716 R4, #790); the compaction write gate (no write while a page compacts, no growth of a full page, a load refused as too costly is a 503) via authz/page-write/{compaction,page-size} (#827); wiki-v2 #919 — no direct write and no settle of a resident document while collab is quiesced via authz/collab-ingress/collab-quiesce; wiki-v2 #999 — a direct write's ragged tables are padded in the same task via authz/collab-ingress/table-direct-write (the table sequencer's import-free seam); wiki-v2 #397 — the settle's and the conditional write's failure lines are content-free via authz/page-write/store-error
  'collaboration/collaboration.util.ts', // seam #61 — htmlToJson imports the #392 attachmentId backfill and the #626 linear unique-id pass, jsonToMarkdown the #699 DOM-releasing Markdown helper, from editor-compat/
  'core/page/services/page.service.ts', // seam #121 — parseProsemirrorContent converts HTML/Markdown off the event loop via editor-compat/content-parse (#626); duplicatePage's insert asks authz/page-copy's copy guard inside its transaction (#573); updatePageContent refuses an append/prepend to a page at the API size cap via authz/page-write/page-size (#716); parseProsemirrorContent holds JSON content to the collab ingress rules via authz/collab-ingress/content-rules (#781); wiki-v2 #919 — update refuses a content write while collab is quiesced, before its row write, via authz/collab-ingress/collab-quiesce; create under a parent locks the parent row in the insert transaction, and a create in its own transaction notes its commit for the route's answer (noteCommittedCreate), via authz/page-write/create-under-parent; in a space with no restriction rows, getSidebarPages lists the children of a parent whose own lineage is not open only to users who may view AND hold a grant on each, and shows a child's expand arrow only when that child's own listing (live, same space, grant-filtered under a non-open lineage, PDP view) would be non-empty, via authz/page-list/sidebar-child-grants; getDeletedSpacePages pages the trash list over viewable rows only, then reads their content within a byte budget, via authz/page-list/trash-content
  'database/repos/comment/comment.repo.ts', // seam §432 — findPageComments selects every column but content, then reads the returned rows' content bounded per row and per response, via authz/comment-resolution/comment-list-content (selectCommentListColumns, attachBoundedCommentContent)
  'integrations/import/services/import.service.ts', // seam #147 — imported Markdown/HTML converted via editor-compat/content-parse (#626); wiki-v2 issue 1032 — the normalize pass runs in the converter child's import-format op, and a Markdown/HTML page's title, text and Yjs state are built in the child's to-json (editor-compat/import/import-format-engine `parseImportPage`, import-page, import-replies), import class; wiki-v2 issue 1035 — a zip import is admitted, and a task whose job cannot be queued is marked failed, via editor-compat/import/import-admission and import-task-failure; wiki-v2 issue 1016 — its refusals, the content rules' included, pass through (import-format-engine `isImportPagePassThrough`); a body that ends inside the file part is a 400, recognized narrowly (editor-compat/import/import-upload-fault)
  'integrations/import/services/file-import-task.service.ts', // seam #176 — zip-import Markdown converted via editor-compat/content-parse (#626); linear page levels via editor-compat/import (#716 I1); a rolled-back import queues its attachments' deletion via editor-compat/import/import-rollback (#716 I2); wiki-v2 issue 1032 — each page's formatting and its title, text and Yjs state come from the converter child (editor-compat/import/import-format-engine), backlinks are a bounded id-pair set (ImportBacklinkSet), the Notion folder matching is indexed (editor-compat/import/notion-folder-index), the export metadata is parsed in the child (editor-compat/import/metadata-engine), the tree build runs in slices (editor-compat/import/import-slices), and the archive pre-flight refuses deep paths and an oversize metadata file (editor-compat/content-parse/import-limits); wiki-v2 #1051 — the pages are converted into a spill outside any transaction and inserted in one short transaction (editor-compat/import/import-page-spill), and the importer is re-checked before it and inside it (editor-compat/import/import-authz-recheck); wiki-v2 issue 1035 — one upload budget per import (editor-compat/import/import-budget) and one deadline per run, its insert transaction bounded (editor-compat/import/import-deadline)
  'integrations/import/services/import-attachment.service.ts', // seam §330 (wiki-v2 issue 1032) — processAttachments plans the page through editor-compat/import/attachment-engine (the converter child's import-refs and import-attachments ops, the reply checked by import-replies), and performs the checked uploads it returns (a Draw.io SVG streamed by editor-compat/import/drawio-svg); wiki-v2 issue 1035 — the page's uploads are charged to the import's budget (editor-compat/import/import-budget), a failed upload is settled and fails the import (editor-compat/import/import-upload-outcome), and a retry backoff ends at the deadline (editor-compat/import/import-deadline `pauseUntilDeadline`)
  'integrations/import/utils/import-formatter.ts', // seam §329 (wiki-v2 issue 1032) — the import pre-pass loads HTML with the bounded loader (editor-compat/import/bounded-html), resolves internal links with editor-compat/import/internal-link-path (shared with the child's link targets), and unwraps attachment nodes at O(1) per move via editor-compat/import/paragraph-unwrap, and converts Notion to-do lists with their nesting via editor-compat/import/notion-todo (#1053); it runs in the converter child, which loads no Nest (its malformed-link warning dropped)
  'integrations/import/utils/import.utils.ts', // seam §335 (wiki-v2 issue 1032) — the archive walks (buildAttachmentCandidates, collectMarkdownAndHtmlFiles) pause once a slice's budget is spent, via editor-compat/import/import-slices
  'integrations/import/processors/file-task.processor.ts', // seam §331 (wiki-v2 issue 1032) — a failed import job sets its task failed only while it is processing (compare-and-set) with a user-worded interruption reason, and a run that throws records its own reason (wiki-v2 issue 1055), via editor-compat/import/import-task-failure
  'integrations/export/export.service.ts', // seam #196 (#699, #716) — bounded export: content + attachments decided before the first byte, attachments streamed, pages serialized in the conversion worker inside one build deadline, via editor-compat/export; page mentions also intersected with an acting service account's view via authz/page-export/mention-targets
  'collaboration/collaboration.module.ts', // new seam #227 (#790) — a collab ws client's error events are logged rate-limited as COLLAB_SOCKET_LIMIT via authz/collab-ingress/socket-limit-log; #810: registers collabSocketBoundsProvider (authz/collab-ingress/socket-bounds), the one CollabSocketBounds per process, hands it to the ws adapter; #1279: imports EdgeTrustModule (authz/trusted-ip/edge-trust.module), the process's one CollabClientTrust, which collabSocketBoundsProvider injects
  'collaboration/adapter/collab-ws.adapter.ts', // new seam (#790) — the collab ws server takes its inbound frame bounds (maxPayload, maxFragments, maxBufferedChunks) from authz/collab-ingress/limits and its upgrade check and slot (the unauthenticated-socket cap, and since #810 the per-address share keyed on the upgrade request, the byte budget's tracking and the pong handler) from the injected CollabSocketBounds (authz/collab-ingress/socket-bounds, #810); Hocuspocus never configures ws
  'collaboration/extensions/authentication.extension.ts', // seam #213 (#537) — the collab connect re-checks the collab token's session via authz/ws-connection/ws-connection-live (the same rule as /api and the notifications socket); the message-less invalid-token refusal (logged by kind), the per-session collab auth rate and the per-user connection cap's early check, all before any read, and the per-user auth rate once the session is live, via the injected CollabSocketBounds (authz/collab-ingress/socket-bounds, #790, #810)
  'collaboration/extensions/redis-sync/redis-sync.extension.ts', // seam §223 (its CCC import added by wiki-v2 #999) — the single-writer document lease via authz/collab-ingress/collab-lease: claim (CAS) at load, CAS renewal with a monotonic deadline (holdsLease), owner-only release, 1013 close on a lost lease, `v2:<serverId>` values, owner re-read for a new connection; wiki-v2 #724 — the pub/sub clients' rate-limited error log via authz/redis/redis-client-hardening
  'collaboration/extensions/persistence.extension.ts', // seam #390 — reconcile-before-store (+ the #731 reconcile memo) + store-failure signal (+ the #731 one-store-per-write skip) via authz/page-write/{reconcile-store,blank-clobber-guard,store-failure-registry,collab-drift-log}; wiki-v2 #397 — the transclusion sync's failure is logged content-free via authz/page-write/store-error; #731 load in place, the load's ydoc-first read and the store's snapshot (made storable for #773 via store-safe-json) via authz/page-write/persistence-steps, the store's loop yields via authz/page-write/yield-to-event-loop; #827 the bounded load, compaction at unload and the superseded-store skip via authz/page-write/compaction; #840 the store order check, the heal image, the stable load and the heal table's boot install via authz/page-write/heal-image{,.installer}; #870 the binding seal's per-document store via authz/page-write/binding-seal; wiki-v2 #919 — a failed store keeps its document resident, its payload and its contributors for the retry via authz/page-write/keep-failed-store
  'collaboration/server/collaboration.controller.ts', // seam #163 — CollabServiceSecretGuard on GET /collab/stats in the separate CollabAppModule process (#80)
  'core/casl/casl.module.ts', // seam #177 — mode-selected WorkspaceAbilityFactory via authz/mode/workspace-ability (remote: users.role confers no workspace authority, #636)
  'core/page/page.module.ts', // seam #183 — mode-selected trash retention via authz/page-delete/trash-retention.provider (remote: the locked, archive-aware RemoteTrashRetentionService, #589)
  'integrations/throttle/throttle.module.ts', // seam #118 (wiki-v2 #724) — the throttler's ioredis client takes its connect timeout, reconnect policy and rate-limited error log from authz/redis/redis-client-hardening; #1285: its failure bounds and storage wrapper from authz/redis/throttle-storage
  'ws/adapter/ws-redis.adapter.ts', // new seam §354 (wiki-v2 #724) — the socket.io pub/sub clients take their connect timeout, reconnect policy and rate-limited error log from authz/redis/redis-client-hardening
  'integrations/queue/queue.module.ts', // seam #117 (wiki-v2 #650) — {ai-queue} and {search-queue} bound to inert queues via authz/queue/inert-queue (their consumers are Enterprise, refused at boot by ADR 0035); wiki-v2 #724 — the BullMQ connection options spread authz/redis/redis-client-hardening's REDIS_CLIENT_HARDENING
  'integrations/redis/redis-config.service.ts', // seam #116 (wiki-v2 #724) — the app's nestjs-ioredis client takes its connect timeout, reconnect policy and rate-limited error log (the library's own error log off) from authz/redis/redis-client-hardening
]);

const posix = (p: string) => p.split(sep).join('/');
const isUpstream = (file: string) =>
  !CCC_PREFIXES.some((p) => file === p || file.startsWith(p + '/'));

describe('fork import boundary — the fork stays independently buildable (issue #172, ADR 0014)', () => {
  const edges: ImportEdge[] = scanImportEdges(SRC_ROOT).map((e) => ({
    ...e,
    file: posix(e.file),
  }));

  it('actually scanned the tree (guards against a silently-empty / broken walk)', () => {
    // A regression that broke the walker/AST (wrong root, parse failure) would find nothing and pass vacuously.
    const files = new Set(edges.map((e) => e.file));
    expect(files.size).toBeGreaterThanOrEqual(100);
    expect(edges.length).toBeGreaterThanOrEqual(500);
    // Sanity: the known seams are present in the scan (so rule 3 is exercising real edges).
    expect(
      edges.some(
        (e) => e.file === 'database/database.module.ts' && e.kind === 'ccc',
      ),
    ).toBe(true);
  });

  it('(rule 2) no CCC-owned code (authz/service-bridge/editor-compat) couples to the closed EE gitlink', () => {
    // Upstream Docmost imports ee/ pervasively (its own EE integration) — out of scope. This guards OUR code.
    const violations = edges
      .filter((e) => e.kind === 'ee' && !isUpstream(e.file))
      .map((e) => `${e.file}  ->  ${e.specifier}`);
    expect(violations).toEqual([]);
  });

  it('(rule 4) no import escapes the fork root (docmost/) — no dependency on the super repo', () => {
    const violations = edges
      .filter((e) => e.kind === 'escape')
      .map((e) => `${e.file}  ->  ${e.specifier}`);
    expect(violations).toEqual([]);
  });

  it('(rule 3) no upstream-owned file imports authz/** or service-bridge/** outside the documented seams', () => {
    const offenders = edges.filter(
      (e) =>
        e.kind === 'ccc' && isUpstream(e.file) && !SEAM_ALLOWLIST.has(e.file),
    );
    // A new upstream file reaching into CCC code. Either move the integration to a documented seam, or (if it
    // genuinely IS a new seam) add it to SEAM_ALLOWLIST here AND to UPSTREAM_MODIFICATIONS.md.
    expect(offenders.map((e) => `${e.file}  ->  ${e.specifier}`)).toEqual([]);
  });

  it('(rule 3 hygiene) every SEAM_ALLOWLIST entry is still an upstream file that imports CCC code (no stale grant)', () => {
    const importers = new Set(
      edges
        .filter((e) => e.kind === 'ccc' && isUpstream(e.file))
        .map((e) => e.file),
    );
    const stale = [...SEAM_ALLOWLIST].filter((f) => !importers.has(f));
    // A seam allow-listed here that no longer imports authz/service-bridge (file deleted, or the import moved).
    // Remove it (dead grant) so the allowlist reflects the true seam set.
    expect(stale).toEqual([]);
  });

  it('every upstream import naming an `ee` path segment resolves into src/ee (the directory the boot refusal checks)', () => {
    const eeNamed = edges.filter(
      (e) => isUpstream(e.file) && !e.file.endsWith('.spec.ts') && e.specifier.split('/').includes('ee'),
    );
    expect(eeNamed.length).toBeGreaterThanOrEqual(15);
    // A wrong-depth require would load EE code from a directory `enterprise-code.ts` never looks at.
    expect(eeNamed.filter((e) => e.kind !== 'ee').map((e) => `${e.file}  ->  ${e.specifier}`)).toEqual([]);
    // Negative fixture: one `..` short of src/ from core/auth/ does not resolve into src/ee.
    expect(classifySpecifier(join(SRC_ROOT, 'core', 'auth', 'probe.ts'), '../ee/x', SRC_ROOT)).not.toBe('ee');
  });
});

// The tree scan is only as strong as the shapes the classifier recognizes. This pins that strength: every
// boundary-crossing idiom must read as its kind, every benign idiom as 'other'. A future edit that weakens
// detection (so a real leak slips through) reds HERE — the mutation guard for the guard itself.
describe('the import classifier recognizes every boundary-crossing shape (meta-guard)', () => {
  const at = (rel: string) => join(SRC_ROOT, rel); // a synthetic importing file, resolved against the real root
  const k = (fileRel: string, spec: string) =>
    classifySpecifier(at(fileRel), spec, SRC_ROOT);

  it("flags 'ee' — @docmost/ee alias and a relative import into ee/", () => {
    expect(k('probe.ts', '@docmost/ee/billing/billing.service')).toBe('ee');
    expect(k('core/page/page.service.ts', '../../ee/billing')).toBe('ee');
  });

  it("flags 'escape' — a relative climb out of docmost/ (the real fork->platform coupling)", () => {
    // apps/server/src/probe.ts: src -> server -> apps -> docmost -> super (4 ups escapes).
    expect(k('probe.ts', '../../../../services/platform/foo')).toBe('escape');
    // deeper file needs more ups; a same-depth-insufficient climb is NOT an escape (stays in docmost/).
    expect(k('probe.ts', '../../../packages/x')).toBe('other');
  });

  it("flags 'ccc' — an import that resolves into authz/, service-bridge/, or editor-compat/", () => {
    expect(
      k(
        'core/auth/auth.controller.ts',
        '../../authz/mode/native-auth-mode.guard',
      ),
    ).toBe('ccc');
    expect(k('app.module.ts', './authz/audit/audit.module')).toBe('ccc');
    expect(
      k('some/upstream/file.ts', '../../service-bridge/service-bridge.module'),
    ).toBe('ccc');
    // editor-compat/ is a CCC module (the typography-schema work); the classifier guards it in lockstep with
    // CCC_PREFIXES so rule 3 fires if an upstream file reaches into it. Path-based, so it holds as it grows.
    expect(k('some/upstream/file.ts', '../../editor-compat/schema/x')).toBe(
      'ccc',
    );
    expect(k('probe.ts', 'src/authz/mode/authz-mode')).toBe('ccc');
  });

  it("classifies benign imports as 'other' (node_modules, non-ee @docmost aliases, internal upstream)", () => {
    expect(k('probe.ts', '@nestjs/common')).toBe('other');
    expect(k('probe.ts', '@docmost/db/repos/user/user.repo')).toBe('other');
    expect(k('probe.ts', '@docmost/transactional/emails/x')).toBe('other');
    expect(k('core/page/page.controller.ts', './page.service')).toBe('other');
    expect(
      k(
        'core/page/page.controller.ts',
        '../casl/abilities/space-ability.factory',
      ),
    ).toBe('other');
  });

  it('collects every import form (static, type-only, export-from, dynamic import(), require)', () => {
    // All six name @docmost/ee/* so the assertion isolates FORM COLLECTION from path resolution.
    const src = [
      "import { A } from '@docmost/ee/a';",
      "import type { B } from '@docmost/ee/b';",
      "export { C } from '@docmost/ee/c';",
      "const d = await import('@docmost/ee/d');",
      "const e = require('@docmost/ee/e');",
      "import f = require('@docmost/ee/f');",
    ].join('\n');
    const edges = scanSource(join(SRC_ROOT, 'core', 'probe.ts'), src, SRC_ROOT);
    // all six forms are seen and classified as ee imports.
    expect(edges.filter((e) => e.kind === 'ee').length).toBe(6);
  });
});
