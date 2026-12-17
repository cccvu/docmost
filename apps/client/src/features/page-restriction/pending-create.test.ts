// wiki-v2 #625: a create answered `Authz-Propagation: pending` is recorded from its response header, and only that
// page's read retries a 403, on a bounded backoff that ends with the record. Any other page's 403, and any other
// status, keeps the app's default retry.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";

type Transform = (data: unknown, headers: unknown, status?: number) => unknown;

const api = vi.hoisted(() => ({
  reply: { status: 200, headers: {} as Record<string, string>, body: "" },
  config: undefined as unknown,
}));
vi.mock("@/lib/api-client", () => ({
  default: {
    defaults: { transformResponse: [(d: unknown) => (typeof d === "string" ? JSON.parse(d) : d)] },
    post: (_url: string, _body: unknown, config: { transformResponse: Transform[] }) => {
      api.config = config;
      let data: unknown = api.reply.body;
      for (const fn of config.transformResponse) {
        data = fn(data, AxiosHeaders.from(api.reply.headers), api.reply.status);
      }
      return Promise.resolve(data);
    },
  },
}));

const notify = vi.hoisted(() => vi.fn());
vi.mock("@mantine/notifications", () => ({ notifications: { show: notify } }));

import { createPage } from "@/features/page/services/page-service";
import {
  PENDING_CREATE_RETRY_DELAYS_MS,
  PENDING_CREATE_TTL_MS,
  clearPendingCreates,
  isPendingCreate,
  notifyIfPendingCreate,
  pendingCreateRetry,
  recordPendingCreate,
} from "./pending-create";

const t = ((k: string) => k) as never;
const PAGE = { id: "11111111-1111-1111-1111-111111111111", slugId: "slug1" };

function httpError(status: number, headers: Record<string, string> = {}): AxiosError {
  const h = new AxiosHeaders();
  return new AxiosError(`HTTP ${status}`, "ERR_BAD_REQUEST", { headers: h } as never, {}, {
    status,
    statusText: "",
    data: {},
    headers,
    config: { headers: h } as never,
  });
}

beforeEach(() => {
  clearPendingCreates();
  notify.mockReset();
  api.reply = {
    status: 200,
    headers: {},
    body: JSON.stringify({ data: PAGE, success: true, status: 200 }),
  };
});
afterEach(() => vi.restoreAllMocks());

describe("createPage records a pending create from its response header", () => {
  it("200 + Authz-Propagation: pending records the page by id and by slug id", async () => {
    api.reply.headers = { "Authz-Propagation": "pending" };
    await expect(createPage({ spaceId: "s" })).resolves.toEqual(PAGE);
    expect(isPendingCreate(PAGE.id)).toBe(true);
    expect(isPendingCreate(PAGE.slugId)).toBe(true);
    expect(isPendingCreate("other")).toBe(false);
  });

  it.each([
    ["confirmed", { "Authz-Propagation": "confirmed" }, 200],
    ["no header", {}, 200],
    ["a non-2xx answer, even with the header", { "Authz-Propagation": "pending" }, 403],
  ])("%s records nothing", async (_n, headers, status) => {
    api.reply.headers = headers;
    api.reply.status = status;
    await createPage({ spaceId: "s" });
    expect(isPendingCreate(PAGE.id)).toBe(false);
    expect(isPendingCreate(PAGE.slugId)).toBe(false);
  });

  it("the transform runs after the api client's own defaults (the JSON parse)", async () => {
    await createPage({ spaceId: "s" });
    const chain = (api.config as { transformResponse: Transform[] }).transformResponse;
    expect(chain).toHaveLength(2);
  });
});

describe("a pending create says it may take a moment", () => {
  it("shows the pending notice for a recorded page, nothing otherwise", () => {
    notifyIfPendingCreate(PAGE, t);
    expect(notify).not.toHaveBeenCalled();
    recordPendingCreate(PAGE);
    notifyIfPendingCreate(PAGE, t);
    expect(notify).toHaveBeenCalledWith({
      message: "Saved; it may take a moment to take effect everywhere",
      color: "blue",
    });
  });
});

describe("pendingCreateRetry is bounded and scoped", () => {
  it("retries a 403 for a pending create on the backoff, then stops", () => {
    recordPendingCreate(PAGE);
    const { retry, retryDelay } = pendingCreateRetry(PAGE.slugId);
    const err = httpError(403);
    PENDING_CREATE_RETRY_DELAYS_MS.forEach((ms, i) => {
      expect(retry(i, err)).toBe(true);
      expect(retryDelay(i, err)).toBe(ms);
    });
    expect(retry(PENDING_CREATE_RETRY_DELAYS_MS.length, err)).toBe(false);
    expect(PENDING_CREATE_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)).toBeLessThan(10_000);
  });

  it("never retries a 403 for any other page", () => {
    recordPendingCreate(PAGE);
    const { retry } = pendingCreateRetry("someone-elses-page");
    expect(retry(0, httpError(403))).toBe(false);
    expect(pendingCreateRetry(undefined).retry(0, httpError(403))).toBe(false);
  });

  it("never retries another status for the pending page (404, 500); the default rules still apply", () => {
    recordPendingCreate(PAGE);
    const { retry, retryDelay } = pendingCreateRetry(PAGE.id);
    expect(retry(0, httpError(404))).toBe(false);
    expect(retry(0, httpError(500))).toBe(false);
    // The app's default: one retry of a short 429, after its Retry-After.
    const limited = httpError(429, { "retry-after": "2" });
    expect(retry(0, limited)).toBe(true);
    expect(retry(1, limited)).toBe(false);
    expect(retryDelay(0, limited)).toBeGreaterThanOrEqual(2_000);
  });

  it("stops once the record expires", () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    recordPendingCreate(PAGE);
    const { retry } = pendingCreateRetry(PAGE.id);
    now += PENDING_CREATE_TTL_MS - 1;
    expect(retry(0, httpError(403))).toBe(true);
    now += 1;
    expect(retry(0, httpError(403))).toBe(false);
    expect(isPendingCreate(PAGE.slugId)).toBe(false);
  });
});
