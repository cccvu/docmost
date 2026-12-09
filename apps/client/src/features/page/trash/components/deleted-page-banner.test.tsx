// wiki-v2 #870: the deleted-page banner's permanent delete confirms through `.mutate` and navigates to the space only
// on success. A refused delete is toasted by the mutation's onError; with `mutateAsync` it would also leave an
// unhandled rejection (the confirm modal drops onConfirm's promise) and never navigate. This pins both.
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const state = vi.hoisted(() => ({
  deleteMutate: vi.fn(),
  refusal: new Error("refused"),
}));

vi.mock("@/features/page/queries/page-query.ts", () => ({
  usePageQuery: () => ({
    data: {
      id: "p1",
      title: "Old page",
      deletedAt: "2026-11-01T00:00:00Z",
      deletedBy: { name: "Ada" },
      space: { slug: "eng" },
    },
  }),
  useRestorePageMutation: () => ({
    mutate: vi.fn(),
    mutateAsync: () => Promise.reject(state.refusal),
    isPending: false,
  }),
  useDeletePageMutation: () => ({
    mutate: state.deleteMutate,
    mutateAsync: () => Promise.reject(state.refusal),
    isPending: false,
  }),
}));
vi.mock("@/features/space/queries/space-query.ts", () => ({
  useGetSpaceBySlugQuery: () => ({
    data: {
      membership: {
        permissions: [
          { action: "manage", subject: "settings" },
          { action: "manage", subject: "page" },
        ],
      },
    },
  }),
}));
// Like the real hook, the modal calls onConfirm and drops what it returns.
vi.mock("@/features/page/hooks/use-delete-page-modal.tsx", () => ({
  useDeletePageModal: () => ({
    openDeleteModal: ({ onConfirm }: { onConfirm: () => unknown }) => {
      onConfirm();
    },
  }),
}));
vi.mock("@/features/page/hooks/use-restore-page-modal.tsx", () => ({
  useRestorePageModal: () => ({ openRestoreModal: vi.fn() }),
}));
vi.mock("@/hooks/use-time-ago.tsx", () => ({ useTimeAgo: () => "1 day ago" }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
}));

import { DeletedPageBanner } from "./deleted-page-banner";

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
});

beforeEach(() => {
  state.deleteMutate.mockReset();
});

afterEach(cleanup);

function renderBanner() {
  render(
    <MantineProvider env="test">
      <MemoryRouter initialEntries={["/s/eng/p/old-page-p1"]}>
        <Routes>
          <Route
            path="/s/eng/p/:slug"
            element={<DeletedPageBanner slugId="p1" />}
          />
          <Route path="/s/eng" element={<p>space home</p>} />
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
}

function clickPermanentDelete() {
  // The banner renders a wide and a narrow button set; either opens the same confirm.
  fireEvent.click(
    screen.getAllByRole("button", { name: "Permanently delete" })[0],
  );
}

describe("DeletedPageBanner — permanent delete (#870)", () => {
  it("confirms through .mutate, and a refusal neither navigates nor rejects unhandled", async () => {
    renderBanner();
    clickPermanentDelete();
    // Give a rejected mutateAsync the turn it needs to surface as unhandled.
    await new Promise((r) => setTimeout(r, 0));

    expect(state.deleteMutate).toHaveBeenCalledTimes(1);
    expect(state.deleteMutate.mock.calls[0][0]).toBe("p1");
    expect(screen.queryByText("space home")).toBeNull();
  });

  it("navigates to the space once the delete succeeds", async () => {
    state.deleteMutate.mockImplementation(
      (_id: string, options?: { onSuccess?: () => void }) =>
        options?.onSuccess?.(),
    );
    renderBanner();
    clickPermanentDelete();

    expect(await screen.findByText("space home")).toBeTruthy();
  });
});
