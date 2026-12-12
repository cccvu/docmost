import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

// wiki-v2 #536: a page in the trash also authenticates read-only, so the demoted notice checks the page first.
const getPageById = vi.hoisted(() => vi.fn());
vi.mock("@/features/page/services/page-service", () => ({ getPageById }));
// The page query as the page and the deleted-page banner read it: the cached page under its key, never fetched here.
vi.mock("@/features/page/queries/page-query", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  return {
    usePageQuery: ({ pageId }: { pageId?: string }) =>
      useQuery({
        queryKey: ["pages", pageId],
        queryFn: () => new Promise(() => {}),
        enabled: false,
      }),
  };
});

import {
  DEMOTED_PAGE_CHECK_MS,
  useDemotedNoticeShown,
} from "./demoted-page-check";

const SLUG = "slug1";
const PAGE = { id: "uuid-1", slugId: SLUG, title: "T", deletedAt: null };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let client: QueryClient;
function run(demoted: boolean, slugId = SLUG) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    ({ d }: { d: boolean }) => useDemotedNoticeShown(d, slugId),
    { wrapper, initialProps: { d: demoted } },
  );
}
const flush = () => act(async () => {});

beforeEach(() => {
  client = new QueryClient();
  client.setQueryData(["pages", SLUG], PAGE);
  client.setQueryData(["pages", PAGE.id], PAGE);
  getPageById.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  client.clear();
});

describe("useDemotedNoticeShown (#536)", () => {
  it("not demoted: nothing to show and nothing read", async () => {
    const { result } = run(false);
    await flush();
    expect(result.current).toBe(false);
    expect(getPageById).not.toHaveBeenCalled();
  });

  it("access changed (the page is not in the trash): held while the page is read, then shown", async () => {
    const read = deferred<typeof PAGE>();
    getPageById.mockReturnValue(read.promise);
    const { result } = run(true);
    await flush();
    expect(getPageById).toHaveBeenCalledWith({ pageId: SLUG });
    expect(result.current).toBe(false); // the read is pending
    await act(async () => read.resolve(PAGE));
    expect(result.current).toBe(true);
    expect(client.getQueryData<typeof PAGE>(["pages", SLUG])?.deletedAt).toBeNull();
  });

  it("the page query already says the page is in the trash: never shown, nothing read", async () => {
    client.setQueryData(["pages", SLUG], { ...PAGE, deletedAt: "2026-12-01T00:00:00Z" });
    const { result } = run(true);
    await flush();
    expect(result.current).toBe(false);
    expect(getPageById).not.toHaveBeenCalled();
  });

  it("someone else trashed the page: the read's answer is stamped into the page query (the banner shows), never the notice", async () => {
    const deletedAt = "2026-12-01T00:00:00Z";
    getPageById.mockResolvedValue({ ...PAGE, deletedAt, title: "fresh" });
    const { result } = run(true);
    await flush();
    expect(result.current).toBe(false);
    for (const key of [SLUG, PAGE.id]) {
      // only deletedAt is taken from the read, as the trash mutation stamps it
      expect(client.getQueryData(["pages", key])).toEqual({ ...PAGE, deletedAt });
    }
  });

  it("a failed read shows the notice", async () => {
    getPageById.mockRejectedValue(new Error("Network Error"));
    const { result } = run(true);
    await flush();
    expect(result.current).toBe(true);
  });

  it(`a read that never answers shows the notice after ${DEMOTED_PAGE_CHECK_MS} ms`, async () => {
    vi.useFakeTimers();
    getPageById.mockReturnValue(new Promise(() => {}));
    const { result } = run(true);
    await flush();
    await act(async () => vi.advanceTimersByTime(DEMOTED_PAGE_CHECK_MS - 1));
    expect(result.current).toBe(false);
    await act(async () => vi.advanceTimersByTime(1));
    expect(result.current).toBe(true);
  });

  it("each demotion is checked again: access restored then narrowed again holds the notice for the new read", async () => {
    getPageById.mockResolvedValueOnce(PAGE);
    const { result, rerender } = run(true);
    await flush();
    expect(result.current).toBe(true);
    rerender({ d: false });
    await flush();
    expect(result.current).toBe(false);
    const read = deferred<typeof PAGE>();
    getPageById.mockReturnValueOnce(read.promise);
    rerender({ d: true });
    expect(result.current).toBe(false); // the earlier answer does not carry over
    await flush();
    expect(getPageById).toHaveBeenCalledTimes(2);
    await act(async () => read.resolve(PAGE));
    expect(result.current).toBe(true);
  });

  it("no slug: shown without a read", async () => {
    const { result } = run(true, "");
    await flush();
    expect(result.current).toBe(true);
    expect(getPageById).not.toHaveBeenCalled();
  });
});
