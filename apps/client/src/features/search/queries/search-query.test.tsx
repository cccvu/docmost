import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

// wiki-v2 #1175: the suggestion cache key carries every request param (two pickers asking the same text of different
// spaces never share an answer) but never `preload`, and the request body carries spaceId only when set.
const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ default: { post } }));

import { useSearchSuggestionsQuery } from "./search-query";

function run(params: Parameters<typeof useSearchSuggestionsQuery>[0]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const view = renderHook(() => useSearchSuggestionsQuery(params), { wrapper });
  return { client, view };
}

const keys = (c: QueryClient) => c.getQueryCache().getAll().map((q) => q.queryKey);

describe("useSearchSuggestionsQuery", () => {
  it("the cache key differs by spaceId and ignores preload", async () => {
    post.mockResolvedValue({ data: { users: [], groups: [] } });
    const a = run({ query: "al", includeUsers: true, spaceId: "s1" });
    const b = run({ query: "al", includeUsers: true, spaceId: "s2" });
    const c = run({ query: "al", includeUsers: true, spaceId: "s1", preload: true });
    await waitFor(() => expect(a.view.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(b.view.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(c.view.result.current.isSuccess).toBe(true));
    expect(keys(a.client)).not.toEqual(keys(b.client));
    expect(keys(a.client)).toEqual(keys(c.client));
  });

  it("the request body has spaceId only when set, and never preload", async () => {
    post.mockClear();
    const set = run({ query: "al", includeUsers: true, spaceId: "s1", preload: true });
    await waitFor(() => expect(set.view.result.current.isSuccess).toBe(true));
    expect(post).toHaveBeenLastCalledWith("/search/suggest", {
      query: "al",
      includeUsers: true,
      spaceId: "s1",
    });
    const unset = run({ query: "al", includeUsers: true });
    await waitFor(() => expect(unset.view.result.current.isSuccess).toBe(true));
    const body = post.mock.calls[post.mock.calls.length - 1][1];
    expect("spaceId" in JSON.parse(JSON.stringify(body))).toBe(false);
    expect("preload" in body).toBe(false);
  });
});
