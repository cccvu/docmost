import { Injectable, Logger } from '@nestjs/common';

/**
 * CCC authorization integration — NOT upstream Docmost code.
 *
 * A typed client for the wiki-v2 platform's Authorization API (the external PDP). All policy —
 * SpiceDB semantics, identity translation, the schema — lives in the platform; this is only a
 * client. FAIL-CLOSED: any transport error or non-200 resolves to "denied" (false / empty), so a
 * platform outage cannot silently grant access. The `try*` methods report that same failure as `null`
 * instead, for callers that must answer "unknown" (a retryable 503, #696) rather than a deny-shaped status. Every
 * PDP repo list primitive uses them too (#716: an empty list reads as "you have nothing"); the fail-closed
 * originals stay for the contract/round-trip specs and any caller for which empty is the right answer.
 */
export type AuthzSubject =
  // A platform principal. `subjectType: 'service'` names a SERVICE ACCOUNT (the platform resolves it to its
  // `service_account` subject, never a user); absent or 'user' is a user principal. The fork sends the service
  // form only for the service leg of a delegated request (#615, #670); every user decision uses the external ref.
  | { principalId: string; subjectType?: 'user' }
  // #1180: the service leg names the person it acts for; the answer never exceeds what that person may do.
  | { principalId: string; subjectType: 'service'; onBehalfOf?: AuthzOnBehalfOf }
  | { provider: string; externalId: string };

/** The person a delegated service account acts for: the fork's own user, by external ref (#1180). */
export interface AuthzOnBehalfOf {
  provider: 'docmost';
  externalId: string;
}

export interface AuthzCheckItem {
  permission: string;
  resourceType: string;
  resourceId: string;
}

/** The platform's Authorization API caps `filter-*` candidate arrays at @ArrayMaxSize(1000). Sending
 *  more in one request is 400'd → the fail-closed client turns that into an empty result, silently
 *  DROPPING authorized objects. So over-cap arrays are chunked to this size and the results unioned. */
const FILTER_CHUNK = 1000;
/** Bounded per-request timeout (ms) so a slow/hung platform cannot hang the wiki request; on timeout the
 *  call aborts and resolves fail-closed. Overridable via PLATFORM_AUTHZ_TIMEOUT_MS. #716: keep it LONGER than the
 *  platform's per-check SpiceDB deadline (SPICEDB_TIMEOUT_MS, 1200 ms): the search PDP lane frees a slot when this
 *  call settles, and the platform's checks for an aborted call keep running until their own deadline, so the lane
 *  bounds SpiceDB work only while inner < outer (pinned by the super repo's check-infra-config §28). */
const DEFAULT_TIMEOUT_MS = 1500;
/** How much longer than the platform's own settle wait the fork's request may take: network, plus the platform's
 *  confirm step after the fence is reached (a dead-letter read, a fully consistent SpiceDB check with its own
 *  1.2 s deadline, a Redis write). Equal to the interceptor's live-session reserve, so the request budget holds. */
export const SETTLE_MARGIN_MS = 1500;
/** Why a settle is asked, when it is not a narrowing fence. `widen`: a widening write, so a pending answer is no alarm. */
export type SettlePurpose = 'widen';
/** A settle's answer; a `pending` says who gave it: the platform (its verdict, logged there) or no one (`settle-*`). */
export type SettleProjection =
  | { status: 'confirmed' }
  | { status: 'pending'; reason: string; from: 'platform' | 'none' };
/** At most one ERROR line per authz path per window. During a PDP brown-out every request fails, so an unthrottled
 *  line per call floods the logs at request rate; one per path per window (with the count it stood for) keeps the
 *  signal. Mirrors the platform's own per-op WARN throttle (pdp.service.ts). */
export const FAILURE_LOG_THROTTLE_MS = 5000;
/** A pending reason as the fork will log it: a short kebab-case word. Anything else from the authorization
 *  service (a third party may implement /sync/settle) is replaced, so it cannot shape the fork's log lines. */
const REASON_RE = /^[a-z][a-z-]{0,31}$/;

/**
 * Parse PLATFORM_AUTHZ_TIMEOUT_MS defensively. A bare `Number(env ?? default)` is a footgun: `Number('')` is
 * `0` and `Number('abc')` is `NaN`, and EITHER makes the AbortController fire immediately → every authz call
 * aborts → this fail-closed client DENIES ALL access (a self-inflicted outage from an empty value that IaC
 * templating can easily produce). So a non-finite or `<= 0` value falls back to `fallback`, and the result is
 * clamped to [250ms, 60000ms]. Mirrors the platform's own config.sanitizeTimeoutMs — duplicated here because
 * the fork can't import platform code across the submodule boundary. (#14)
 */
export function sanitizeAuthzTimeoutMs(
  raw: string | undefined,
  fallback: number,
): number {
  const clamp = (ms: number): number => Math.min(Math.max(ms, 250), 60000);
  const n = Number(raw ?? fallback);
  return clamp(Number.isFinite(n) && n > 0 ? n : fallback);
}

/** The bound on one call to the platform's Authorization API, in ms: `PLATFORM_AUTHZ_TIMEOUT_MS`, sanitized. */
export function authzCallTimeoutMs(): number {
  return sanitizeAuthzTimeoutMs(process.env.PLATFORM_AUTHZ_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
}

@Injectable()
export class HttpAuthzClient {
  private readonly logger = new Logger(HttpAuthzClient.name);
  private readonly baseUrl =
    process.env.PLATFORM_AUTHZ_URL ?? 'http://platform:4000';
  private readonly secret = process.env.PLATFORM_AUTHZ_SERVICE_SECRET ?? '';
  private readonly timeoutMs = authzCallTimeoutMs();

  private readonly lastFailureLogMs = new Map<string, number>();
  private readonly suppressedFailures = new Map<string, number>();

  /** Log a failed authz call at ERROR, throttled per path (the key set is the client's own fixed paths).
   *  The leading token is a stable contract: log-based alerting matches on it. */
  private logFailure(path: string, what: string): void {
    const now = Date.now();
    const last = this.lastFailureLogMs.get(path);
    if (last !== undefined && now - last < FAILURE_LOG_THROTTLE_MS) {
      this.suppressedFailures.set(path, (this.suppressedFailures.get(path) ?? 0) + 1);
      return;
    }
    const suppressed = this.suppressedFailures.get(path) ?? 0;
    this.lastFailureLogMs.set(path, now);
    this.suppressedFailures.set(path, 0);
    this.logger.error(
      `AUTHZ_PDP_CALL_FAILED path=${path} ${what}${suppressed > 0 ? ` (+${suppressed} more failures suppressed)` : ''}`,
    );
  }

  private async post<T>(path: string, body: unknown): Promise<T | null> {
    // Bound the call: abort after `timeoutMs` so a hung platform can't hang the wiki request. The
    // AbortError lands in the catch below → returns null → the caller fails closed (deny / empty).
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-authz-service-secret': this.secret,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        // The request carries the shared service secret: never re-send it to wherever a redirect points.
        redirect: 'error',
      });
      if (!res.ok) {
        this.logFailure(path, `-> HTTP ${res.status}`);
        return null;
      }
      // Every caller reads an object envelope; a 2xx `null`, scalar or array is the same failure as a non-2xx.
      const parsed: unknown = await res.json();
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.logFailure(path, '-> 2xx with a non-object body');
        return null;
      }
      return parsed as T;
    } catch (e) {
      this.logFailure(path, `failed: ${(e as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async check(
    subject: AuthzSubject,
    permission: string,
    resourceType: string,
    resourceId: string,
  ): Promise<boolean> {
    const r = await this.post<{ allowed: boolean }>('/authz/check', {
      subject,
      permission,
      resourceType,
      resourceId,
    });
    return r?.allowed === true;
  }

  /** POST `/authz/check-bulk`; the raw `results` when the envelope is well-formed (an array of exactly the
   *  requested length), else null. Element types are validated by the two public callers below. */
  private async bulkResults(
    subject: AuthzSubject,
    checks: AuthzCheckItem[],
  ): Promise<unknown[] | null> {
    const r = await this.post<{ results: unknown }>('/authz/check-bulk', {
      subject,
      checks,
    });
    if (Array.isArray(r?.results) && r.results.length === checks.length)
      return r.results;
    if (r)
      this.logFailure('/authz/check-bulk', '-> malformed results envelope');
    return null;
  }

  async checkBulk(
    subject: AuthzSubject,
    checks: AuthzCheckItem[],
  ): Promise<boolean[]> {
    if (checks.length === 0) return [];
    const results = await this.bulkResults(subject, checks);
    // Fail-closed on a MALFORMED 200 (a buggy/Byzantine platform): a non-array or wrong-length `results`
    // must not flow downstream as boolean[]. Deny the whole batch, and coerce each element to a strict
    // boolean so a truthy non-boolean (e.g. 1, "yes") can never read as an allow.
    if (!results) return checks.map(() => false);
    return results.map((x) => x === true);
  }

  /**
   * {@link checkBulk} that reports FAILURE distinctly — `null` — instead of collapsing it into all-`false`.
   * Required wherever `false` is NOT a deny: `locked` is false for an UNRESTRICTED page, so a failed batch
   * read as `locked=false` would make a restricted page look open (#492). `null` covers a transport error,
   * timeout, non-2xx, a malformed envelope, AND any non-boolean element (a Byzantine `locked: "yes"` must not
   * read as unrestricted either).
   */
  async tryCheckBulk(
    subject: AuthzSubject,
    checks: AuthzCheckItem[],
  ): Promise<boolean[] | null> {
    if (checks.length === 0) return [];
    const results = await this.bulkResults(subject, checks);
    if (!results) return null;
    if (!results.every((x): x is boolean => typeof x === 'boolean')) {
      this.logFailure('/authz/check-bulk', '-> non-boolean result element');
      return null;
    }
    return results;
  }

  async filterResources(
    subject: AuthzSubject,
    permission: string,
    resourceType: string,
    candidateIds: string[],
  ): Promise<string[]> {
    if (candidateIds.length === 0) return [];
    // Chunk to the platform's 1000-cap and union the allowed ids; a single over-cap request would be
    // 400'd and silently dropped. Each chunk is independently fail-closed (a null result adds nothing).
    const allowed = new Set<string>();
    for (let i = 0; i < candidateIds.length; i += FILTER_CHUNK) {
      const batch = candidateIds.slice(i, i + FILTER_CHUNK);
      const r = await this.post<{ ids: string[] }>('/authz/filter-resources', {
        subject,
        permission,
        resourceType,
        candidateIds: batch,
      });
      // Fail-closed on a malformed 200: only union string ids from an actual array (a string `ids` would
      // otherwise iterate per-character; a non-array would throw).
      if (Array.isArray(r?.ids))
        for (const id of r.ids) if (typeof id === 'string') allowed.add(id);
    }
    return [...allowed];
  }

  /**
   * {@link filterResources} that reports FAILURE distinctly — `null` — instead of collapsing a failed chunk into
   * "none of these" (#696). For a caller that must not read "the PDP could not answer" as "nothing is authorized"
   * (search would otherwise scan on, and answer an empty 200, during a brown-out). `null` covers a transport error,
   * timeout, non-2xx, and a malformed 200 (a non-array `ids` or a non-string element) on ANY chunk. On success the
   * answer is the allowed candidates in the caller's order, each once: an id the caller did not offer is never
   * returned.
   */
  async tryFilterResources(
    subject: AuthzSubject,
    permission: string,
    resourceType: string,
    candidateIds: string[],
  ): Promise<string[] | null> {
    if (candidateIds.length === 0) return [];
    const allowed = new Set<string>();
    for (let i = 0; i < candidateIds.length; i += FILTER_CHUNK) {
      const batch = candidateIds.slice(i, i + FILTER_CHUNK);
      const r = await this.post<{ ids: unknown }>('/authz/filter-resources', {
        subject,
        permission,
        resourceType,
        candidateIds: batch,
      });
      if (!r) return null;
      const ids = r.ids;
      if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string')) {
        this.logFailure('/authz/filter-resources', '-> malformed ids');
        return null;
      }
      for (const id of ids) allowed.add(id);
    }
    // In the caller's candidate order, once each: an id the caller did not offer is dropped.
    const out: string[] = [];
    for (const id of candidateIds) {
      if (allowed.delete(id)) out.push(id);
    }
    return out;
  }

  async lookupResources(
    subject: AuthzSubject,
    permission: string,
    resourceType: string,
  ): Promise<string[]> {
    const r = await this.post<{ ids: string[] }>('/authz/lookup-resources', {
      subject,
      permission,
      resourceType,
    });
    // Fail-closed on a malformed 200: a non-array (or non-string elements) yields the empty set.
    return Array.isArray(r?.ids)
      ? r.ids.filter((id): id is string => typeof id === 'string')
      : [];
  }

  /**
   * {@link lookupResources} that reports FAILURE distinctly — `null` — instead of collapsing it into "no resources"
   * (#716). For the PDP repos' list primitives, where an empty answer reads as "you have nothing" (a blank sidebar, a
   * 403 on a favorite, an empty suggestion list) when the PDP merely could not answer. `null` covers a transport
   * error, timeout, non-2xx, and a malformed 200 (a non-array `ids` or any non-string element). On success: each id
   * once, in the platform's order.
   */
  async tryLookupResources(
    subject: AuthzSubject,
    permission: string,
    resourceType: string,
  ): Promise<string[] | null> {
    const r = await this.post<{ ids: unknown }>('/authz/lookup-resources', {
      subject,
      permission,
      resourceType,
    });
    if (!r) return null;
    const ids = r.ids;
    if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string')) {
      this.logFailure('/authz/lookup-resources', '-> malformed ids');
      return null;
    }
    return [...new Set(ids)];
  }

  /**
   * The subject-side filter: of these Docmost user ids, which hold `permission` on the resource?
   * Backs the reverse-index recipient filters (`getUserIdsWith*Access`). The platform echoes the
   * passing subject refs back, so we recover Docmost user ids directly. FAIL-CLOSED → empty on error (a failed
   * chunk is skipped). The PDP repos use {@link tryFilterSubjects} instead (#716).
   */
  async filterSubjects(
    permission: string,
    resourceType: string,
    resourceId: string,
    candidateUserIds: string[],
  ): Promise<string[]> {
    if (candidateUserIds.length === 0) return [];
    // Chunk to the platform's 1000-cap and union the recovered user ids (see filterResources).
    const allowed = new Set<string>();
    for (let i = 0; i < candidateUserIds.length; i += FILTER_CHUNK) {
      const batch = candidateUserIds.slice(i, i + FILTER_CHUNK);
      const candidates = batch.map((externalId) => ({
        provider: 'docmost',
        externalId,
      }));
      const r = await this.post<{ subjects: Array<{ externalId?: string }> }>(
        '/authz/filter-subjects',
        {
          permission,
          resourceType,
          resourceId,
          candidates,
        },
      );
      // Fail-closed on a malformed 200: skip the chunk unless `subjects` is an array of objects carrying a
      // string externalId (a non-array would throw; a bare string would iterate per-character).
      if (!Array.isArray(r?.subjects)) continue;
      for (const s of r.subjects)
        if (s && typeof s.externalId === 'string') allowed.add(s.externalId);
    }
    return [...allowed];
  }

  /**
   * {@link filterSubjects} that reports FAILURE distinctly — `null` — instead of skipping a failed chunk (#716): a
   * dropped chunk silently removes its users from a recipient list, and an all-failed call reads as "nobody may see
   * this". `null` covers a transport error, timeout, non-2xx, and a malformed 200 (a non-array `subjects`, or any
   * element without a string `externalId`) on ANY chunk. On success: the allowed candidates in the caller's order,
   * each once; a subject the caller did not offer is never returned.
   */
  async tryFilterSubjects(
    permission: string,
    resourceType: string,
    resourceId: string,
    candidateUserIds: string[],
  ): Promise<string[] | null> {
    if (candidateUserIds.length === 0) return [];
    const allowed = new Set<string>();
    for (let i = 0; i < candidateUserIds.length; i += FILTER_CHUNK) {
      const batch = candidateUserIds.slice(i, i + FILTER_CHUNK);
      const r = await this.post<{ subjects: unknown }>('/authz/filter-subjects', {
        permission,
        resourceType,
        resourceId,
        candidates: batch.map((externalId) => ({ provider: 'docmost', externalId })),
      });
      if (!r) return null;
      const subjects = r.subjects;
      if (
        !Array.isArray(subjects) ||
        !subjects.every(
          (s): s is { externalId: string } =>
            !!s && typeof s === 'object' && typeof (s as { externalId?: unknown }).externalId === 'string',
        )
      ) {
        this.logFailure('/authz/filter-subjects', '-> malformed subjects');
        return null;
      }
      for (const s of subjects) allowed.add(s.externalId);
    }
    // In the caller's candidate order, once each: a subject the caller did not offer is dropped.
    const out: string[] = [];
    for (const id of candidateUserIds) {
      if (allowed.delete(id)) out.push(id);
    }
    return out;
  }

  /**
   * #501 Part B: ask the platform whether its relay has projected every outbox row up to `position` into the PDP
   * (`POST /sync/settle`), waiting at most `waitMs` there. Resolves `confirmed` ONLY on a well-formed 200 that says
   * so; anything else — a platform without the route (404), a timeout, a transport error, a malformed body — is
   * `pending` (an unproven change must never read as enforced). Never throws. Its own deadline (the platform's
   * wait plus a margin), not the 1.5 s decision timeout. `from` says who answered a `pending`: `'none'` (a
   * `settle-*` reason) means the platform gave NO verdict, so it logged nothing; `'platform'` is the platform's own
   * reason, already logged and alarmed there. `purpose` is sent only when given (an older platform answers 400 to it:
   * `settle-http-400`, pending).
   */
  async settleProjection(
    position: string,
    waitMs: number,
    purpose?: SettlePurpose,
  ): Promise<SettleProjection> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      waitMs + SETTLE_MARGIN_MS,
    );
    (timer as unknown as { unref?: () => void }).unref?.();
    try {
      const res = await fetch(`${this.baseUrl}/sync/settle`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-authz-service-secret': this.secret,
        },
        // No purpose: the body a narrowing fence has always sent.
        body: JSON.stringify(
          purpose === undefined
            ? { position, timeoutMs: waitMs }
            : { position, timeoutMs: waitMs, purpose },
        ),
        signal: controller.signal,
        redirect: 'error', // carries the service secret (see post())
      });
      if (!res.ok)
        return { status: 'pending', reason: `settle-http-${res.status}`, from: 'none' };
      const body = (await res.json()) as {
        status?: unknown;
        reason?: unknown;
      } | null;
      if (body?.status === 'confirmed') return { status: 'confirmed' };
      if (body?.status !== 'pending')
        return { status: 'pending', reason: 'settle-malformed', from: 'none' };
      // A verdict from the platform: its own reason (never `settle-*`, which marks "no verdict" below).
      const reason =
        typeof body.reason === 'string' && REASON_RE.test(body.reason)
          ? body.reason
          : 'unrecognized';
      return {
        status: 'pending',
        reason: reason.startsWith('settle-') ? 'unrecognized' : reason,
        from: 'platform',
      };
    } catch {
      return {
        status: 'pending',
        reason: controller.signal.aborted
          ? 'settle-timeout'
          : 'settle-unreachable',
        from: 'none',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
