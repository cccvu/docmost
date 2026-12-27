import { readFileSync } from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';
import { AuthzOnBehalfOf, HttpAuthzClient } from '../http-authz.client';
import { serviceSubject } from '../page-delete/page-delete-decision';
import { PlatformAuditClient } from '../audit/platform-audit.client';
import { parseEdgeTrust, platformEdgeTrustFetch } from '../collab-ingress/client-trust';

/**
 * PEP↔PDP CONSUMER contract (fork / Docmost side of the seam) — GitHub Task #16, contract #13.
 *
 * The fork's enforcement funnels EVERY fine-grained authorization decision through
 * `HttpAuthzClient` (the PEP calling the platform's Authorization API) and forwards domain
 * audit through `PlatformAuditClient`. If the wire shape this consumer emits silently drifts from
 * what the platform (producer) expects, the platform will answer "deny"/"no match" to malformed
 * requests and — because the client is FAIL-CLOSED — the fork keeps running while quietly enforcing
 * NOTHING correctly (or, worse, mis-parsing a response into a grant). This spec pins the consumer
 * half so any such drift breaks a test instead of security.
 *
 * INTENDED behavior asserted (from the http-authz.client.ts / platform-audit.client.ts doc-comments:
 * "All policy ... lives in the platform; this is only a client. FAIL-CLOSED"):
 *   (a) each method emits the exact canonical request: POST, correct path, x-authz-service-secret
 *       header, and an exact body shape (toEqual — no extra/renamed/missing fields);
 *   (b) given the canonical response, the client returns the correctly parsed result;
 *   (c) the client FAILS CLOSED (false / empty) on any non-200 or transport error, and its try* methods report
 *       that same failure as `null` (#696, #716), never as an empty answer;
 *   (d) the audit client POSTs {events:[...]} to /audit/ingest with the secret and is
 *       fire-and-forget — it never throws, even on failure.
 *
 * Approach: drive the REAL client classes against a real loopback http server on an ephemeral port
 * (no Docker, no live stack) so the assertions are made against the bytes actually put on the wire
 * by the real `fetch` path, not a hand-rolled fetch stub.
 *
 * source of truth: docs/integrations/authorization/authorization-service.openapi.json (the canonical,
 * published contract, in THIS fork). This spec DERIVES its canonical request/response bodies and its
 * parse expectations directly from that OpenAPI file, so a drift between the fork client and the
 * published contract breaks a test. (Supersedes the retired contract/pep-pdp.contract.json fixture and
 * the hand-copied inline mirror that used to live here; because the canonical contract now ships inside
 * the fork, reading it needs no cross-submodule path.)
 */

const SERVICE_SECRET = 'test-service-secret';

// The canonical outbound contract, read from the published OpenAPI shipped in this fork. Path is relative
// to this spec: contract/ -> authz -> src -> server -> apps -> docmost(root) -> docs/...
const OAS_PATH = join(
  __dirname,
  '../../../../../docs/integrations/authorization/authorization-service.openapi.json',
);
const OAS = JSON.parse(readFileSync(OAS_PATH, 'utf8')) as {
  paths: Record<string, { post?: { operationId?: string; requestBody: any; responses: any }; get?: { operationId?: string; responses: any } }>;
};

/** Pull { path, canonical request example, canonical 2xx response example } for one operationId. */
function op(operationId: string): { path: string; request: any; response: any } {
  for (const [path, item] of Object.entries(OAS.paths)) {
    if (item.post?.operationId === operationId) {
      const request = item.post.requestBody.content['application/json'].example;
      const res = item.post.responses['200'] ?? item.post.responses['202'];
      const response = res.content['application/json'].example;
      return { path, request, response };
    }
  }
  throw new Error(`operation ${operationId} not found in ${OAS_PATH}`);
}

// Fixtures derived from the published contract. `expected` is what the fork client MUST return after
// parsing the canonical response — the parse rule IS the contract, asserted against the real client
// below (not the client's own code). filterSubjects also carries the raw input ids it is called with
// (pre-wrapping) so we can prove the client wraps them into {provider:'docmost', externalId}.
const _check = op('check');
const _checkBulk = op('checkBulk');
const _filterResources = op('filterResources');
const _lookupResources = op('lookupResources');
const _filterSubjects = op('filterSubjects');
const _auditIngest = op('auditIngest');
const _settleProjection = op('settleProjection'); // OPTIONAL op (1.1.0, #501)

const CONTRACT = {
  check: { ..._check, expected: _check.response.allowed === true },
  checkBulk: { ..._checkBulk, expected: _checkBulk.response.results as boolean[] },
  filterResources: { ..._filterResources, expected: _filterResources.response.ids as string[] },
  lookupResources: { ..._lookupResources, expected: _lookupResources.response.ids as string[] },
  filterSubjects: {
    ..._filterSubjects,
    inputUserIds: (_filterSubjects.request.candidates as Array<{ externalId: string }>).map((c) => c.externalId),
    expected: (_filterSubjects.response.subjects as Array<{ externalId?: string }>)
      .map((s) => s.externalId)
      .filter(Boolean) as string[],
  },
  auditIngest: { path: _auditIngest.path, event: _auditIngest.request.events[0] },
} as const;

interface CapturedRequest {
  method: string | undefined;
  path: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: any;
}

// Programmable next response for the loopback server: a 2xx/non-2xx JSON reply, or `{ destroy: true }`
// which drops the socket mid-flight to simulate a transport error (undici → "fetch failed").
type NextResponse = { status: number; body: unknown } | { destroy: true };

describe('PEP↔PDP consumer contract — real clients over a loopback PDP (#13)', () => {
  let server: http.Server;
  let baseUrl: string;
  let captured: CapturedRequest | undefined;
  let nextResponse: NextResponse;

  let authz: HttpAuthzClient;
  let audit: PlatformAuditClient;

  const savedEnv = {
    url: process.env.PLATFORM_AUTHZ_URL,
    secret: process.env.PLATFORM_AUTHZ_SERVICE_SECRET,
  };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        captured = {
          method: req.method,
          path: req.url,
          headers: req.headers,
          body: raw ? JSON.parse(raw) : undefined,
        };
        if ('destroy' in nextResponse) {
          req.socket.destroy();
          return;
        }
        res.writeHead(nextResponse.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(nextResponse.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    // The clients read these env vars at construction time (field initializers), so set BEFORE `new`.
    process.env.PLATFORM_AUTHZ_URL = baseUrl;
    process.env.PLATFORM_AUTHZ_SERVICE_SECRET = SERVICE_SECRET;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env.PLATFORM_AUTHZ_URL = savedEnv.url;
    process.env.PLATFORM_AUTHZ_SERVICE_SECRET = savedEnv.secret;
  });

  beforeEach(() => {
    captured = undefined;
    nextResponse = { status: 200, body: {} };
    authz = new HttpAuthzClient();
    audit = new PlatformAuditClient();
  });

  /** Assert the common wire envelope every PEP→PDP call must carry (invariant: method+path+secret). */
  function expectEnvelope(path: string) {
    expect(captured).toBeDefined();
    expect(captured!.method).toBe('POST');
    expect(captured!.path).toBe(path);
    expect(captured!.headers['x-authz-service-secret']).toBe(SERVICE_SECRET);
    expect(String(captured!.headers['content-type'])).toContain('application/json');
  }

  // Independent pin on the response KEY NAMES the client depends on. Because `expected` above derives from
  // the same canonical example the loopback returns, a rename of a response key that was applied to BOTH
  // the contract and the client could otherwise stay green; asserting the key names here makes such a
  // rename fail this test. (The untouched, still-required pep-pdp-roundtrip spec, real controller x real
  // client with an independent oracle, is the runtime backstop.)
  it('the canonical contract exposes the expected /authz response keys (independent pin)', () => {
    expect(CONTRACT.check.response).toHaveProperty('allowed');
    expect(CONTRACT.checkBulk.response).toHaveProperty('results');
    expect(CONTRACT.filterResources.response).toHaveProperty('ids');
    expect(CONTRACT.lookupResources.response).toHaveProperty('ids');
    expect(CONTRACT.filterSubjects.response).toHaveProperty('subjects');
    expect(Array.isArray(CONTRACT.filterSubjects.response.subjects)).toBe(true);
    expect(CONTRACT.filterSubjects.response.subjects[0]).toHaveProperty('externalId');
  });

  // ---------------------------------------------------------------------------------------------
  // the delegated service leg's person (1.5.0, wiki-v2 #1180)
  // ---------------------------------------------------------------------------------------------
  describe('a service subject names the person it acts for (onBehalfOf, 1.5.0)', () => {
    const SUBJECT = (OAS as any).components.schemas.Subject;
    const USER_ID = '0198c2a1-0000-7000-8000-000000000001';
    const SA = '0198c2a1-0000-7000-8000-0000000000sa';
    const subject = serviceSubject(SA, { id: USER_ID });

    it('the Subject schema declares onBehalfOf with exactly the keys the client sends', () => {
      const keys: Record<keyof AuthzOnBehalfOf, true> = { provider: true, externalId: true };
      const obo = SUBJECT.properties.onBehalfOf;
      expect(obo.additionalProperties).toBe(false);
      expect(Object.keys(obo.properties).sort()).toEqual(Object.keys(keys).sort());
      expect(obo.required.sort()).toEqual(Object.keys(keys).sort());
      expect(obo.properties.provider.enum).toEqual(['docmost']);
      // Every key of the subject the fork builds is declared (the schema is closed).
      expect(Object.keys(subject).filter((k) => !(k in SUBJECT.properties))).toEqual([]);
    });

    it('the delete legs send it to check-bulk verbatim: the service account, acting for the person', async () => {
      expect(subject).toEqual({
        principalId: SA,
        subjectType: 'service',
        onBehalfOf: { provider: 'docmost', externalId: USER_ID },
      });
      nextResponse = { status: 200, body: { results: [true] } };
      expect(await authz.tryCheckBulk(subject, [{ permission: 'edit', resourceType: 'page', resourceId: 'p1' }])).toEqual([
        true,
      ]);
      expectEnvelope('/authz/check-bulk');
      expect(captured!.body.subject).toEqual(subject);
    });

    it('the search and export-mention legs send it to filter-resources verbatim', async () => {
      nextResponse = { status: 200, body: { ids: ['p1'] } };
      expect(await authz.tryFilterResources(subject, 'view', 'page', ['p1', 'p2'])).toEqual(['p1']);
      expectEnvelope('/authz/filter-resources');
      expect(captured!.body.subject).toEqual(subject);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // settleProjection() — the OPTIONAL /sync/settle op (#501 Part B)
  // ---------------------------------------------------------------------------------------------
  describe('settleProjection() (optional)', () => {
    const F = _settleProjection;

    it('POSTs the canonical /sync/settle request and reads a canonical confirmed', async () => {
      expect(F.response.status).toBe('confirmed');
      nextResponse = { status: 200, body: F.response };
      const out = await authz.settleProjection(F.request.position, F.request.timeoutMs);
      expect(out).toEqual({ status: 'confirmed' });
      expectEnvelope(F.path);
      expect(captured!.body).toEqual(F.request);
    });

    it('an implementation without the route (404) reads as pending, never as an error', async () => {
      nextResponse = { status: 404, body: { error: 'not found' } };
      expect((await authz.settleProjection('1.1', 0)).status).toBe('pending');
    });
  });

  // ---------------------------------------------------------------------------------------------
  // the edge trust — the OPTIONAL GET /authz/edge-trust op (1.3.0, wiki-v2 #810), config the collab server reads
  // ---------------------------------------------------------------------------------------------
  describe('platformEdgeTrustFetch() (optional GET)', () => {
    const entry = Object.entries(OAS.paths).find(([, item]) => item.get?.operationId === 'getEdgeTrust');
    const path = entry?.[0];
    const get = entry?.[1].get;

    it('is published as a GET with no request body, and its example parses', () => {
      expect(path).toBe('/authz/edge-trust');
      expect(entry![1].post).toBeUndefined();
      expect(get).not.toHaveProperty('requestBody');
      const example = get!.responses['200'].content['application/json'].example;
      expect(parseEdgeTrust(example)).toEqual(example);
      // the published cap is the parser's: one more entry makes the whole answer malformed (share off)
      const cap = get!.responses['200'].content['application/json'].schema.properties.trustedProxies.maxItems;
      expect(parseEdgeTrust({ trustedProxies: Array(cap).fill('198.51.100.1'), xffTrusted: true })).not.toBeNull();
      expect(parseEdgeTrust({ trustedProxies: Array(cap + 1).fill('198.51.100.1'), xffTrusted: true })).toBeNull();
    });

    it('GETs the published path with the service secret and no body, and returns the body as served', async () => {
      const example = get!.responses['200'].content['application/json'].example;
      nextResponse = { status: 200, body: example };
      const fetchTrust = platformEdgeTrustFetch('remote', { PLATFORM_AUTHZ_URL: baseUrl, PLATFORM_AUTHZ_SERVICE_SECRET: SERVICE_SECRET });
      expect(await fetchTrust!()).toEqual({ body: example });
      expect(captured!.method).toBe('GET');
      expect(captured!.path).toBe(path);
      expect(captured!.headers['x-authz-service-secret']).toBe(SERVICE_SECRET);
      expect(captured!.body).toBeUndefined();
    });

    it('an implementation without the route (404, the reference stub) is a reason, never a body', async () => {
      expect(Object.keys(get!.responses)).toContain('404');
      nextResponse = { status: 404, body: { error: 'not found' } };
      const fetchTrust = platformEdgeTrustFetch('remote', { PLATFORM_AUTHZ_URL: baseUrl, PLATFORM_AUTHZ_SERVICE_SECRET: SERVICE_SECRET });
      expect(await fetchTrust!()).toEqual({ reason: 'http_404' });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // check()
  // ---------------------------------------------------------------------------------------------
  describe('check()', () => {
    const F = CONTRACT.check;

    it('POSTs the canonical /authz/check request and returns the parsed allowed decision', async () => {
      // Invariant (a)+(b): exact request envelope/body, and the response { allowed } is parsed.
      nextResponse = { status: 200, body: F.response };
      const out = await authz.check(F.request.subject, F.request.permission, F.request.resourceType, F.request.resourceId);
      expect(out).toBe(F.expected);
      expectEnvelope(F.path);
      expect(captured!.body).toEqual(F.request);
    });

    it('parses { allowed:false } as a deny (only strict true is a grant)', async () => {
      // Invariant (b): the client must not coerce a falsey/absent decision into a grant.
      nextResponse = { status: 200, body: { allowed: false } };
      expect(await authz.check(F.request.subject, 'view', 'space', 'sp-eng')).toBe(false);
    });

    it('FAILS CLOSED (denies) on a non-200 from the PDP', async () => {
      // Invariant (c): a platform outage/5xx must never silently grant.
      nextResponse = { status: 503, body: { error: 'unavailable' } };
      expect(await authz.check(F.request.subject, 'view', 'space', 'sp-eng')).toBe(false);
    });

    it('FAILS CLOSED (denies) on a transport error', async () => {
      // Invariant (c): a dropped connection must resolve to deny, not throw or grant.
      nextResponse = { destroy: true };
      expect(await authz.check(F.request.subject, 'view', 'space', 'sp-eng')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // checkBulk()
  // ---------------------------------------------------------------------------------------------
  describe('checkBulk()', () => {
    const F = CONTRACT.checkBulk;

    it('POSTs the canonical /authz/check-bulk request and returns the parsed results array', async () => {
      // Invariant (a)+(b): body carries { subject, checks[] }; response { results } is returned in order.
      nextResponse = { status: 200, body: F.response };
      const out = await authz.checkBulk(F.request.subject, [...F.request.checks]);
      expect(out).toEqual(F.expected);
      expectEnvelope(F.path);
      expect(captured!.body).toEqual(F.request);
    });

    it('short-circuits to [] without any PDP call for an empty check set', async () => {
      // Invariant: no wasted round trip; nothing hits the wire.
      const out = await authz.checkBulk(F.request.subject, []);
      expect(out).toEqual([]);
      expect(captured).toBeUndefined();
    });

    it('FAILS CLOSED to an all-false array of the SAME length on a non-200', async () => {
      // Invariant (c): length must be preserved so callers index results positionally, all denied.
      nextResponse = { status: 500, body: {} };
      expect(await authz.checkBulk(F.request.subject, [...F.request.checks])).toEqual(
        new Array(F.request.checks.length).fill(false),
      );
    });

    it('FAILS CLOSED to an all-false array of the SAME length on a transport error', async () => {
      // Invariant (c): same as above for a dropped connection.
      nextResponse = { destroy: true };
      expect(await authz.checkBulk(F.request.subject, [...F.request.checks])).toEqual(
        new Array(F.request.checks.length).fill(false),
      );
    });
  });

  // ---------------------------------------------------------------------------------------------
  // tryCheckBulk() — the same op, with a failure reported as `null` (unknown) instead of all-false. Required
  // where `false` is not a deny: `locked=false` relaxes access.
  // ---------------------------------------------------------------------------------------------
  describe('tryCheckBulk()', () => {
    const F = CONTRACT.checkBulk;

    it('POSTs the canonical /authz/check-bulk request and returns the parsed results array', async () => {
      nextResponse = { status: 200, body: F.response };
      const out = await authz.tryCheckBulk(F.request.subject, [...F.request.checks]);
      expect(out).toEqual(F.expected);
      expectEnvelope(F.path);
      expect(captured!.body).toEqual(F.request);
    });

    it('short-circuits to [] without any PDP call for an empty check set', async () => {
      expect(await authz.tryCheckBulk(F.request.subject, [])).toEqual([]);
      expect(captured).toBeUndefined();
    });

    it('reports a 503 as null, never as all-false', async () => {
      nextResponse = { status: 503, body: { error: 'unavailable' } };
      expect(await authz.tryCheckBulk(F.request.subject, [...F.request.checks])).toBeNull();
    });

    it('reports a transport error as null', async () => {
      nextResponse = { destroy: true };
      expect(await authz.tryCheckBulk(F.request.subject, [...F.request.checks])).toBeNull();
    });

    it('reports a malformed 200 as null: a wrong-length results array, or a non-boolean element', async () => {
      nextResponse = { status: 200, body: { results: [true] } };
      expect(await authz.tryCheckBulk(F.request.subject, [...F.request.checks])).toBeNull();
      nextResponse = { status: 200, body: { results: F.request.checks.map(() => 'false') } };
      expect(await authz.tryCheckBulk(F.request.subject, [...F.request.checks])).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------------------------
  // filterResources()
  // ---------------------------------------------------------------------------------------------
  describe('filterResources()', () => {
    const F = CONTRACT.filterResources;

    it('POSTs the canonical /authz/filter-resources request and returns the authorized id subset', async () => {
      // Invariant (a)+(b): body { subject, permission, resourceType, candidateIds }; response { ids }.
      nextResponse = { status: 200, body: F.response };
      const out = await authz.filterResources(F.request.subject, F.request.permission, F.request.resourceType, [...F.request.candidateIds]);
      expect(out).toEqual(F.expected);
      expectEnvelope(F.path);
      expect(captured!.body).toEqual(F.request);
    });

    it('short-circuits to [] without any PDP call for an empty candidate set', async () => {
      const out = await authz.filterResources(F.request.subject, 'view', 'page', []);
      expect(out).toEqual([]);
      expect(captured).toBeUndefined();
    });

    it('FAILS CLOSED to [] (reveal nothing) on a non-200', async () => {
      // Invariant (c): a filter path that fails must expose zero objects, never the raw candidates.
      nextResponse = { status: 502, body: {} };
      expect(await authz.filterResources(F.request.subject, 'view', 'page', [...F.request.candidateIds])).toEqual([]);
    });

    it('FAILS CLOSED to [] on a transport error', async () => {
      nextResponse = { destroy: true };
      expect(await authz.filterResources(F.request.subject, 'view', 'page', [...F.request.candidateIds])).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // lookupResources()
  // ---------------------------------------------------------------------------------------------
  describe('lookupResources()', () => {
    const F = CONTRACT.lookupResources;

    it('POSTs the canonical /authz/lookup-resources request and returns the parsed id list', async () => {
      // Invariant (a)+(b): body { subject, permission, resourceType }; response { ids }.
      nextResponse = { status: 200, body: F.response };
      const out = await authz.lookupResources(F.request.subject, F.request.permission, F.request.resourceType);
      expect(out).toEqual(F.expected);
      expectEnvelope(F.path);
      expect(captured!.body).toEqual(F.request);
    });

    it('FAILS CLOSED to [] on a non-200', async () => {
      // Invariant (c): reverse-index lookup that fails yields no objects.
      nextResponse = { status: 500, body: {} };
      expect(await authz.lookupResources(F.request.subject, 'view', 'page')).toEqual([]);
    });

    it('FAILS CLOSED to [] on a transport error', async () => {
      nextResponse = { destroy: true };
      expect(await authz.lookupResources(F.request.subject, 'view', 'page')).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // filterSubjects()  (subject-side reverse filter)
  // ---------------------------------------------------------------------------------------------
  describe('filterSubjects()', () => {
    const F = CONTRACT.filterSubjects;

    it('wraps candidate user ids into docmost subject refs and returns the passing externalIds', async () => {
      // Invariant (a)+(b): body carries `candidates` (NOT `subject`); response { subjects } → externalIds.
      nextResponse = { status: 200, body: F.response };
      const out = await authz.filterSubjects(F.request.permission, F.request.resourceType, F.request.resourceId, [...F.inputUserIds]);
      expect(out).toEqual(F.expected);
      expectEnvelope(F.path);
      expect(captured!.body).toEqual(F.request);
      // Belt-and-braces: the subject-side call must NOT carry a `subject` envelope field.
      expect(captured!.body.subject).toBeUndefined();
    });

    it('drops subjects with no externalId when parsing the response', async () => {
      // Invariant (b): only real, echoed docmost user ids come back (filter of falsy externalIds).
      nextResponse = { status: 200, body: { subjects: [
        { provider: 'docmost', externalId: 'u1' },
        { provider: 'docmost' },            // missing externalId → dropped
        { provider: 'docmost', externalId: 'u3' },
      ] } };
      expect(await authz.filterSubjects('view', 'page', 'pg-1', ['u1', 'u2', 'u3'])).toEqual(['u1', 'u3']);
    });

    it('short-circuits to [] without any PDP call for an empty candidate set', async () => {
      const out = await authz.filterSubjects('view', 'page', 'pg-1', []);
      expect(out).toEqual([]);
      expect(captured).toBeUndefined();
    });

    it('FAILS CLOSED to [] (no recipients) on a non-200', async () => {
      // Invariant (c): a failed recipient filter must expose nobody, not the raw candidate list.
      nextResponse = { status: 503, body: {} };
      expect(await authz.filterSubjects('view', 'page', 'pg-1', ['u1', 'u2', 'u3'])).toEqual([]);
    });

    it('FAILS CLOSED to [] on a transport error', async () => {
      nextResponse = { destroy: true };
      expect(await authz.filterSubjects('view', 'page', 'pg-1', ['u1', 'u2', 'u3'])).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // try* list methods (#696, #716): the same canonical request and parse, with failure reported as null
  // (the PDP repos turn it into a retryable 503), never as the fail-closed empty answer above.
  // ---------------------------------------------------------------------------------------------
  describe('tryFilterResources() / tryLookupResources() / tryFilterSubjects() (#716)', () => {
    const R = CONTRACT.filterResources;
    const L = CONTRACT.lookupResources;
    const S = CONTRACT.filterSubjects;

    it('emit the SAME canonical requests and parse the canonical responses like the fail-closed originals', async () => {
      nextResponse = { status: 200, body: R.response };
      expect(
        await authz.tryFilterResources(R.request.subject, R.request.permission, R.request.resourceType, [...R.request.candidateIds]),
      ).toEqual(R.expected);
      expectEnvelope(R.path);
      expect(captured!.body).toEqual(R.request);

      nextResponse = { status: 200, body: L.response };
      expect(await authz.tryLookupResources(L.request.subject, L.request.permission, L.request.resourceType)).toEqual(
        L.expected,
      );
      expectEnvelope(L.path);
      expect(captured!.body).toEqual(L.request);

      nextResponse = { status: 200, body: S.response };
      expect(
        await authz.tryFilterSubjects(S.request.permission, S.request.resourceType, S.request.resourceId, [...S.inputUserIds]),
      ).toEqual(S.expected);
      expectEnvelope(S.path);
      expect(captured!.body).toEqual(S.request);
    });

    it.each([
      ['a non-200', { status: 503, body: {} } as NextResponse],
      ['a transport error', { destroy: true } as NextResponse],
      ['a malformed 200', { status: 200, body: { ids: 'x', subjects: 'x' } } as NextResponse],
    ])('report %s as null (unknown), never as [] (none)', async (_label, response) => {
      nextResponse = response;
      expect(await authz.tryFilterResources(R.request.subject, 'view', 'page', [...R.request.candidateIds])).toBeNull();
      expect(await authz.tryLookupResources(L.request.subject, 'view', 'space')).toBeNull();
      expect(await authz.tryFilterSubjects('view', 'page', 'pg-1', ['u1', 'u2'])).toBeNull();
    });

    it('a healthy empty answer stays [] (a real "none")', async () => {
      nextResponse = { status: 200, body: { ids: [], subjects: [] } };
      expect(await authz.tryFilterResources(R.request.subject, 'view', 'page', ['a'])).toEqual([]);
      expect(await authz.tryLookupResources(L.request.subject, 'view', 'space')).toEqual([]);
      expect(await authz.tryFilterSubjects('view', 'page', 'pg-1', ['u1'])).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // audit forwarder — fire-and-forget contract
  // ---------------------------------------------------------------------------------------------
  describe('PlatformAuditClient.forward()', () => {
    const F = CONTRACT.auditIngest;

    it('POSTs { events:[...] } to /audit/ingest with the service secret', async () => {
      // Invariant (d): the audit envelope wraps events under `events` and carries the shared secret.
      nextResponse = { status: 202, body: {} };
      await audit.forward([{ ...F.event }]);
      expectEnvelope(F.path);
      expect(captured!.body).toEqual({ events: [F.event] });
    });

    it('skips the call entirely for an empty batch', async () => {
      await audit.forward([]);
      expect(captured).toBeUndefined();
    });

    it('is fire-and-forget: NEVER throws on a non-200 (event dropped, request unblocked)', async () => {
      // Invariant (d): audit must never break a user request — opposite posture to the authz client.
      nextResponse = { status: 503, body: {} };
      await expect(audit.forward([{ ...F.event }])).resolves.toBeUndefined();
    });

    it('is fire-and-forget: NEVER throws on a transport error', async () => {
      nextResponse = { destroy: true };
      await expect(audit.forward([{ ...F.event }])).resolves.toBeUndefined();
    });
  });
});
