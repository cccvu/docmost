// wiki-v2 #1172: the Access tab's decisions as truth tables. The blockers mirror the server's refusals
// (restrict 409 hides_subpages; unrestrict 403 actor_cannot_edit, 409 hides_page, 409 exposes_subpages), and the
// outcome message is honest (I89): only a 4xx refusal or a coded 503 says nothing changed; a dropped connection,
// a timeout, a 504 or any other 5xx is unknown; a step-up says nothing; a pending propagation says so.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";

const openConfirm = vi.hoisted(() => vi.fn());
vi.mock("@mantine/modals", () => ({ modals: { openConfirmModal: openConfirm } }));

import {
  aclWriteOutcomeMessage,
  blockerReason,
  confirmUnrestrict,
  restrictBlocker,
  unrestrictBlocker,
  type RestrictionInfoView,
} from "./page-restriction-ux";

const t = ((k: string) => k) as never;

function info(over: Partial<RestrictionInfoView> & { canEdit?: boolean } = {}): RestrictionInfoView {
  const { canEdit = true, ...rest } = over;
  return {
    hasDirectRestriction: false,
    hasInheritedRestriction: false,
    hasUnrestrictedSubpages: false,
    userAccess: { canView: true, canEdit, canManage: true },
    ...rest,
  };
}

function httpError(status: number, data?: unknown): AxiosError {
  const headers = new AxiosHeaders();
  return new AxiosError(`HTTP ${status}`, "ERR_BAD_RESPONSE", { headers } as never, {}, {
    status,
    statusText: "",
    data,
    headers: {},
    config: { headers } as never,
  });
}

describe("restrictBlocker", () => {
  const cases: Array<[string, Partial<RestrictionInfoView> & { canEdit?: boolean }, string | null]> = [
    ["open page, no open sub-pages", {}, null],
    ["open page with an unrestricted sub-page", { hasUnrestrictedSubpages: true }, "subpages"],
    ["under a restricted parent (restricting it is the fix)", { hasInheritedRestriction: true }, null],
    ["without edit (the server does not refuse restrict for it)", { canEdit: false }, null],
    ["already restricted (a repeat is a no-op)", { hasDirectRestriction: true, hasUnrestrictedSubpages: true }, null],
  ];
  it.each(cases)("%s", (_name, over, expected) => {
    expect(restrictBlocker(info(over))).toBe(expected);
  });
});

describe("unrestrictBlocker", () => {
  const cases: Array<[string, Partial<RestrictionInfoView> & { canEdit?: boolean }, string | null]> = [
    ["not restricted: nothing to remove", { hasInheritedRestriction: true, canEdit: false }, null],
    ["restricted, editable, top level, closed sub-pages", { hasDirectRestriction: true }, null],
    ["restricted without edit", { hasDirectRestriction: true, canEdit: false, hasInheritedRestriction: true }, "cannot_edit"],
    ["restricted under a restricted parent", { hasDirectRestriction: true, hasInheritedRestriction: true, hasUnrestrictedSubpages: true }, "parent_restricted"],
    ["restricted with an unrestricted sub-page", { hasDirectRestriction: true, hasUnrestrictedSubpages: true }, "exposed_subpages"],
  ];
  it.each(cases)("%s", (_name, over, expected) => {
    expect(unrestrictBlocker(info(over))).toBe(expected);
  });
});

describe("blockerReason", () => {
  it("has one sentence per blocker and none for null", () => {
    const reasons = (["subpages", "exposed_subpages", "parent_restricted", "cannot_edit"] as const).map((b) =>
      blockerReason(b, t),
    );
    expect(new Set(reasons).size).toBe(4);
    reasons.forEach((r) => expect(r).toBeTruthy());
    expect(blockerReason(null, t)).toBeNull();
  });

  // The server counts trashed sub-pages, which have no Share dialog; an unrestrict's blocking sub-pages are visible
  // to nobody, so that reason must not send the admin to a fix no dialog offers.
  it("the restrict reason names the trash and its two ways out", () => {
    const reason = blockerReason("subpages", t);
    expect(reason).toMatch(/including any in the trash/);
    expect(reason).toMatch(/restore a trashed one/);
    expect(reason).toMatch(/delete it permanently/);
    // A restored sub-page is open to the whole space until the restrict lands.
    expect(reason).toMatch(/Restoring makes it, and the sub-pages trashed with it, readable to everyone in the space until each is restricted\.$/);
  });

  it("the unrestrict reason says no one can open them and offers no in-dialog fix", () => {
    const reason = blockerReason("exposed_subpages", t);
    expect(reason).toMatch(/including any in the trash/);
    expect(reason).toMatch(/no one can open them/);
    expect(reason).not.toMatch(/Restrict them first/);
  });
});

describe("aclWriteOutcomeMessage", () => {
  const UNKNOWN = "Couldn't confirm whether this was saved — showing the current settings";
  const msg = (error: unknown) => aclWriteOutcomeMessage({ ok: false, error }, t, "Failed");

  it("success: silent when confirmed or absent; a pending propagation says so", () => {
    expect(aclWriteOutcomeMessage({ ok: true, propagation: "confirmed" }, t, "F")).toBeNull();
    expect(aclWriteOutcomeMessage({ ok: true, propagation: null }, t, "F")).toBeNull();
    expect(aclWriteOutcomeMessage({ ok: true, propagation: "pending" }, t, "F")).toEqual({
      kind: "pending",
      message: "Saved; it may take a moment to take effect everywhere",
    });
  });

  it("a coded 409 refusal shows the server's sentence", () => {
    expect(msg(httpError(409, { code: "hides_subpages", message: "restrict the sub-pages first" }))).toEqual({
      kind: "refused",
      message: "restrict the sub-pages first",
    });
  });

  it("a coded 403 refusal shows the server's sentence", () => {
    expect(msg(httpError(403, { code: "self_grant", message: "you cannot grant yourself" }))).toEqual({
      kind: "refused",
      message: "you cannot grant yourself",
    });
  });

  it("an uncoded 4xx is still a refusal, in the client's words", () => {
    expect(msg(httpError(400, { message: ["pageId must be a UUID"] }))).toEqual({
      kind: "refused",
      message: "Failed (HTTP 400)",
    });
  });

  it.each(["engine_busy", "grant_ceiling_unconfirmed"])("a coded 503 (%s) says nothing changed", (code) => {
    const n = msg(httpError(503, { code, message: "busy" }));
    expect(n?.kind).toBe("refused");
    expect(n?.message).toContain("Nothing changed");
  });

  it("step_up_required is silent (the api client is redirecting)", () => {
    expect(msg(httpError(403, { code: "step_up_required", message: "confirm" }))).toBeNull();
  });

  it.each([
    ["an uncoded 503", httpError(503, { message: "Service Unavailable" })],
    ["a 500", httpError(500, { code: "x", message: "boom" })],
    ["a 502", httpError(502)],
    ["a 504 upstream_timeout", httpError(504, { code: "upstream_timeout", message: "may have been applied" })],
    ["a network error", new AxiosError("Network Error", "ERR_NETWORK")],
    ["a timeout", new AxiosError("timeout", "ECONNABORTED")],
    ["a non-HTTP error", new TypeError("boom")],
  ])("%s is an unknown outcome", (_name, error) => {
    expect(msg(error)).toEqual({ kind: "unknown", message: UNKNOWN });
  });
});

describe("confirmUnrestrict", () => {
  beforeEach(() => {
    openConfirm.mockReset();
  });

  it("resolves true on confirm, with the clearing consequence stated", async () => {
    openConfirm.mockImplementation((o: { onConfirm: () => void; onClose: () => void }) => {
      o.onConfirm();
      o.onClose();
    });
    await expect(confirmUnrestrict(t)).resolves.toBe(true);
    const opts = openConfirm.mock.calls[0][0];
    expect(opts.labels).toEqual({ confirm: "Open to everyone", cancel: "Cancel" });
  });

  it("resolves false on cancel or dismiss", async () => {
    openConfirm.mockImplementationOnce((o: { onCancel: () => void }) => o.onCancel());
    await expect(confirmUnrestrict(t)).resolves.toBe(false);
    openConfirm.mockImplementationOnce((o: { onClose: () => void }) => o.onClose());
    await expect(confirmUnrestrict(t)).resolves.toBe(false);
  });
});
