// A refused move to the trash says why. In remote mode the server refuses a trash when the person cannot edit the page
// or one of its sub-pages (403 trash_needs_edit) or when the tree changed meanwhile (409 trash_subtree_changed), and
// nothing moves; the toast shows the server's fixed sentence. A bare refusal keeps the generic text and status. The
// permanent delete keeps upstream's handling: the space-admin refusal is an uncoded 403 whose text is shown as is.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AxiosError, AxiosHeaders } from "axios";
import type { ReactNode } from "react";

const mocks = vi.hoisted(() => ({
  show: vi.fn(),
  deletePage: vi.fn(),
}));
vi.mock("@mantine/notifications", () => ({ notifications: { show: mocks.show } }));
vi.mock("@/features/page/services/page-service", () => ({ deletePage: mocks.deletePage }));
vi.mock("@/main.tsx", () => ({
  queryClient: { invalidateQueries: async () => {}, setQueryData: () => {}, getQueryData: () => undefined },
}));
vi.mock("@/features/websocket/use-query-emit", () => ({ useQueryEmit: () => () => {} }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

import { useDeletePageMutation, useRemovePageMutation } from "./page-query";

function httpError(status: number, data: unknown): AxiosError {
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, {}, {
    status,
    statusText: "",
    data,
    headers: AxiosHeaders.from({}),
    config: { headers: new AxiosHeaders() },
  });
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

async function failingWith(hook: () => { mutateAsync: (id: string) => Promise<unknown> }, error: unknown) {
  mocks.deletePage.mockRejectedValueOnce(error);
  const { result } = renderHook(hook, { wrapper });
  await act(async () => {
    await result.current.mutateAsync("p1").catch(() => undefined);
  });
}

describe("useRemovePageMutation — a refused trash says why", () => {
  beforeEach(() => {
    mocks.show.mockClear();
    mocks.deletePage.mockReset();
  });
  afterEach(() => cleanup());

  it("trash_needs_edit (403) shows the server's sentence in a red toast", async () => {
    const message =
      "You need edit access to this page and to every sub-page under it, so nothing was moved to the trash. Ask someone who can edit all of them to move it.";
    await failingWith(useRemovePageMutation, httpError(403, { message, code: "trash_needs_edit" }));
    expect(mocks.show).toHaveBeenCalledTimes(1);
    expect(mocks.show).toHaveBeenCalledWith({ message, color: "red" });
  });

  it("trash_subtree_changed (409) shows its sentence too", async () => {
    const message = "The page tree changed while it was being moved to the trash, so nothing was moved. Try again.";
    await failingWith(useRemovePageMutation, httpError(409, { message, code: "trash_subtree_changed" }));
    expect(mocks.show).toHaveBeenCalledWith({ message, color: "red" });
  });

  it("a coded 503 keeps the generic text with its status and adds that nothing changed", async () => {
    await failingWith(useRemovePageMutation, httpError(503, { message: "x", code: "trash_unconfirmed" }));
    expect(mocks.show).toHaveBeenCalledWith({
      message: "Failed to delete page (HTTP 503). Nothing changed. Try again in a moment.",
      color: "red",
    });
  });

  it("a bare 403 (no code) keeps the generic text with its status, never the raw server string", async () => {
    await failingWith(useRemovePageMutation, httpError(403, { message: "Forbidden", statusCode: 403 }));
    expect(mocks.show).toHaveBeenCalledWith({ message: "Failed to delete page (HTTP 403)", color: "red" });
  });
});

describe("useDeletePageMutation — the permanent delete keeps upstream's handling", () => {
  beforeEach(() => {
    mocks.show.mockClear();
    mocks.deletePage.mockReset();
  });
  afterEach(() => cleanup());

  it("the uncoded space-admin 403 shows its own text", async () => {
    const message = "Only space admins can permanently delete pages";
    await failingWith(useDeletePageMutation, httpError(403, { message, statusCode: 403 }));
    expect(mocks.show).toHaveBeenCalledWith({ message, color: "red" });
  });
});
