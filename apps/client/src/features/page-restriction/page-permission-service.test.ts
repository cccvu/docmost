// wiki-v2 #1172: an access write returns the server's `Authz-Propagation` header. The api client resolves to the
// body only, so the service reads the header in a response transform appended after the instance's own (JSON).
import { describe, it, expect, vi, beforeEach } from "vitest";
import serviceSource from "@/ee/page-permission/services/page-permission-service.ts?raw";
import { AxiosHeaders } from "axios";

type Transform = (data: unknown, headers: unknown, status?: number) => unknown;

const api = vi.hoisted(() => ({
  reply: { status: 200, headers: {} as Record<string, string>, body: '{"success":true}' },
  seen: undefined as unknown,
  post: vi.fn(),
}));
vi.mock("@/lib/api-client", () => ({
  default: {
    defaults: { transformResponse: [(d: unknown) => (typeof d === "string" ? JSON.parse(d) : d)] },
    post: (url: string, body: unknown, config: { transformResponse: Transform[] }) => {
      api.post(url, body);
      let data: unknown = api.reply.body;
      for (const fn of config.transformResponse) {
        data = fn(data, AxiosHeaders.from(api.reply.headers), api.reply.status);
      }
      api.seen = data;
      return Promise.resolve(data);
    },
  },
}));

import {
  addPagePermission,
  removePagePermission,
  restrictPage,
  unrestrictPage,
  updatePagePermissionRole,
} from "@/ee/page-permission/services/page-permission-service";
import { PagePermissionRole } from "@/ee/page-permission/types/page-permission.types";

beforeEach(() => {
  api.post.mockReset();
  api.reply = { status: 200, headers: {}, body: '{"success":true}' };
});

describe("page-permission-service writes (#1172)", () => {
  it("returns pending when the server says so, and keeps the default JSON parse", async () => {
    api.reply.headers = { "Authz-Propagation": "pending" };
    await expect(restrictPage("p1")).resolves.toEqual({ propagation: "pending" });
    expect(api.seen).toEqual({ success: true });
    expect(api.post).toHaveBeenCalledWith("/pages/restrict", { pageId: "p1" });
  });

  it("returns confirmed, or null when the header is absent", async () => {
    api.reply.headers = { "authz-propagation": "confirmed" };
    await expect(unrestrictPage("p1")).resolves.toEqual({ propagation: "confirmed" });
    api.reply.headers = {};
    await expect(
      addPagePermission({ pageId: "p1", role: PagePermissionRole.READER, userIds: ["u"] }),
    ).resolves.toEqual({ propagation: null });
  });

  it("every write reports it, on its own route", async () => {
    api.reply.headers = { "Authz-Propagation": "pending" };
    await expect(removePagePermission({ pageId: "p1", userIds: ["u"] })).resolves.toEqual({
      propagation: "pending",
    });
    await expect(
      updatePagePermissionRole({ pageId: "p1", role: PagePermissionRole.WRITER, userId: "u" }),
    ).resolves.toEqual({ propagation: "pending" });
    expect(api.post.mock.calls.map((c) => c[0])).toEqual(["/pages/remove-permission", "/pages/update-permission"]);
  });

  it("every write's route is a literal at its own call site, where route scans can read it", () => {
    for (const route of [
      "restrict",
      "add-permission",
      "remove-permission",
      "update-permission",
      "remove-restriction",
    ]) {
      expect(serviceSource).toContain(`api.post("/pages/${route}",`);
    }
  });

  it("an error response's header is never read as the write's", async () => {
    api.reply = { status: 503, headers: { "Authz-Propagation": "pending" }, body: "{}" };
    await expect(restrictPage("p1")).resolves.toEqual({ propagation: null });
  });
});
