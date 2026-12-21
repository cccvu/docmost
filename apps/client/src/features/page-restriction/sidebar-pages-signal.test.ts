// The tree reconcile bounds its reads with an abort signal; it only works if every page of the cursor loop sends it.
import { describe, it, expect, vi, beforeEach } from "vitest";

const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api-client", () => ({ default: { post } }));

import { getAllSidebarPages } from "@/features/page/services/page-service";

const page = (nextCursor: string | null) => ({ data: { items: [], meta: { nextCursor } } });

describe("getAllSidebarPages passes the caller's signal on every page", () => {
  beforeEach(() => post.mockReset());

  it("the first and every later page of the cursor loop carry the signal", async () => {
    post.mockResolvedValueOnce(page("c2")).mockResolvedValueOnce(page("c3")).mockResolvedValueOnce(page(null));
    const signal = new AbortController().signal;
    const result = await getAllSidebarPages({ spaceId: "s1" } as never, signal);
    expect(post).toHaveBeenCalledTimes(3);
    expect(post.mock.calls.map((call) => call[2]?.signal)).toEqual([signal, signal, signal]);
    expect(post.mock.calls.map((call) => call[1].cursor)).toEqual([undefined, "c2", "c3"]);
    expect(result.pages).toHaveLength(3);
  });

  it("an aborted read rejects the whole run, so no partial list is returned", async () => {
    const controller = new AbortController();
    post.mockResolvedValueOnce(page("c2")).mockImplementationOnce((_url, _body, config) => {
      controller.abort();
      return Promise.reject(Object.assign(new Error("canceled"), { name: "CanceledError", config }));
    });
    await expect(getAllSidebarPages({ spaceId: "s1" } as never, controller.signal)).rejects.toThrow("canceled");
  });
});
