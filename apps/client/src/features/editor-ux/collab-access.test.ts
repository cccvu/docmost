import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  COLLAB_COMPACTING_BASE_MS,
  COLLAB_EPOCH_STALE_PREFIX,
  COLLAB_LOAD_TRY_LATER_REASON,
  COLLAB_PAGE_COMPACTING_REASON,
  collabRefusalKind,
  parseEpochStaleReason,
  COLLAB_LOST_RETRY_MS,
  COLLAB_RETRY_MIN_MS,
  COLLAB_TRY_LATER_BASE_MS,
  COLLAB_UPDATE_REFUSED_PREFIX,
  COLLAB_UPDATE_UNRESOLVED,
  COLLAB_UNRESOLVED_RETRY_MS,
  CollabAccessEvent,
  CollabAccessState,
  classifyCollabCloseReason,
  collabAllowsEditing,
  collabAwaitsRetry,
  collabRetryDelay,
  currentCollabToken,
  initialCollabAccess,
  isCollabTokenExpired,
  nextCollabAccess,
  refusedRuleOf,
  WS_CLOSE_MESSAGE_TOO_BIG,
} from "./collab-access";
import {
  COLLAB_LOCAL_COPY_RULE,
  collabRefusalCause,
} from "./collab-refusal-cause";

/** An unsigned JWT with the given exp (seconds). jwt-decode only decodes. */
const jwt = (exp: number) =>
  `e30.${btoa(JSON.stringify({ exp })).replace(/=+$/, "")}.sig`;

// cccvu/wiki-v2#501 — an open editor must react when the server narrows its collab access.
describe("nextCollabAccess", () => {
  it("a per-document server close on a live socket reconnects so the server re-decides", () => {
    const step = nextCollabAccess(initialCollabAccess, {
      kind: "server-close",
      socketConnected: true,
    });
    expect(step.reconnect).toBe(true);
    expect(step.markDisconnected).toBe(false);
    expect(collabAllowsEditing(step.state)).toBe(true); // not decided yet
  });

  it("a raw socket close is left to the provider (it already reconnects)", () => {
    const step = nextCollabAccess(initialCollabAccess, {
      kind: "server-close",
      socketConnected: false,
    });
    expect(step.reconnect).toBe(false);
  });

  // #537: the collab token is bound to the session that minted it, so the FIRST refusal refetches it once.
  it("the first refusal that is not a token expiry refetches the token once and is NOT lost", () => {
    const step = nextCollabAccess(initialCollabAccess, {
      kind: "auth-failed",
      tokenExpired: false,
    });
    expect(step.refreshToken).toBe(true);
    expect(step.state.lost).toBe(false);
    expect(step.state.refreshed).toBe(true);
    expect(step.markDisconnected).toBe(false);
    expect(collabAllowsEditing(step.state)).toBe(true); // not decided yet
  });

  it("a refusal after that refetch (no authentication in between) means access is lost: stop editing, show the lost status", () => {
    const first = nextCollabAccess(initialCollabAccess, {
      kind: "auth-failed",
      tokenExpired: false,
    });
    const second = nextCollabAccess(first.state, {
      kind: "auth-failed",
      tokenExpired: false,
    });
    expect(second.refreshToken).toBe(false); // no loop
    expect(second.state.lost).toBe(true);
    expect(second.markDisconnected).toBe(true);
    expect(collabAllowsEditing(second.state)).toBe(false);
    // and it stays final: a further refusal never refetches again
    const third = nextCollabAccess(second.state, {
      kind: "auth-failed",
      tokenExpired: false,
    });
    expect(third.refreshToken).toBe(false);
    expect(third.state.lost).toBe(true);
  });

  it("a successful authentication resets the refetch, so a later refusal refetches once again", () => {
    const first = nextCollabAccess(initialCollabAccess, {
      kind: "auth-failed",
      tokenExpired: false,
    });
    const ok = nextCollabAccess(first.state, {
      kind: "authenticated",
      scope: "read-write",
    });
    expect(ok.state).toEqual({ ...initialCollabAccess, wasWritable: true });
    const later = nextCollabAccess(ok.state, {
      kind: "auth-failed",
      tokenExpired: false,
    });
    expect(later.refreshToken).toBe(true);
    expect(later.state.lost).toBe(false);
  });

  it("a failed refetch means access is lost", () => {
    const first = nextCollabAccess(initialCollabAccess, {
      kind: "auth-failed",
      tokenExpired: false,
    });
    const failed = nextCollabAccess(first.state, { kind: "refresh-failed" });
    expect(failed.refreshToken).toBe(false);
    expect(failed.state.lost).toBe(true);
    expect(failed.markDisconnected).toBe(true);
    expect(collabAllowsEditing(failed.state)).toBe(false);
  });

  it("an expired token refetches every time and is not lost by the refusal itself", () => {
    const step = nextCollabAccess(initialCollabAccess, {
      kind: "auth-failed",
      tokenExpired: true,
    });
    expect(step.refreshToken).toBe(true);
    expect(step.state).toEqual(initialCollabAccess);
    expect(step.markDisconnected).toBe(false);
    // an expiry after a non-expiry refetch still refreshes and does not use up or end the state
    const afterRefetch = nextCollabAccess(
      { ...initialCollabAccess, refreshed: true },
      { kind: "auth-failed", tokenExpired: true },
    );
    expect(afterRefetch.refreshToken).toBe(true);
    expect(afterRefetch.state.lost).toBe(false);
  });

  it("a failed refetch after an expiry is lost too (upstream left the editor editable, syncing nothing)", () => {
    const expired = nextCollabAccess(initialCollabAccess, {
      kind: "auth-failed",
      tokenExpired: true,
    });
    const failed = nextCollabAccess(expired.state, { kind: "refresh-failed" });
    expect(failed.state.lost).toBe(true);
    expect(failed.markDisconnected).toBe(true);
    expect(collabAllowsEditing(failed.state)).toBe(false);
    // and a successful authentication (e.g. the provider's own reconnect) clears it
    const ok = nextCollabAccess(failed.state, {
      kind: "authenticated",
      scope: "read-write",
    });
    expect(collabAllowsEditing(ok.state)).toBe(true);
  });

  it("a demoted user re-authenticates read-only and can no longer edit", () => {
    const step = nextCollabAccess(initialCollabAccess, {
      kind: "authenticated",
      scope: "readonly",
    });
    expect(step.state).toEqual({
      ...initialCollabAccess,
      readOnly: true,
    });
    expect(collabAllowsEditing(step.state)).toBe(false);
  });

  it("a read-write authentication (e.g. access restored) clears lost and read-only", () => {
    const step = nextCollabAccess(
      { ...initialCollabAccess, lost: true, readOnly: true, refreshed: true },
      { kind: "authenticated", scope: "read-write" },
    );
    expect(step.state).toEqual({ ...initialCollabAccess, wasWritable: true });
    expect(collabAllowsEditing(step.state)).toBe(true);
  });
});

// cccvu/wiki-v2#536 — the revalidator closes a connection that lost edit access; the reconnect authenticates it
// read-only. That editor says why it stopped taking input (`demoted`, shown by CollabPageNotices).
describe("demoted (#536)", () => {
  const auth = (state: CollabAccessState, scope: string | undefined) =>
    nextCollabAccess(state, { kind: "authenticated", scope }).state;
  const writer = auth(initialCollabAccess, "read-write");

  it("a read-only authentication after a read-write one is a demotion, through the revalidator's close", () => {
    const closed = nextCollabAccess(writer, {
      kind: "server-close",
      socketConnected: true,
      reason: "Server closed the connection", // Hocuspocus's default for the revalidator's `connection.close()`
    });
    expect(closed.reconnect).toBe(true);
    expect(closed.state).toBe(writer);
    const demoted = auth(closed.state, "readonly");
    expect(demoted).toEqual({
      ...initialCollabAccess,
      readOnly: true,
      wasWritable: true,
      demoted: true,
    });
    expect(collabAllowsEditing(demoted)).toBe(false);
  });

  it("a reader authenticated read-only from the start is not demoted, however often it re-authenticates", () => {
    const reader = auth(auth(initialCollabAccess, "readonly"), "readonly");
    expect(reader.readOnly).toBe(true);
    expect(reader.wasWritable).toBe(false);
    expect(reader.demoted).toBe(false);
  });

  it("stays demoted across further read-only authentications, and a read-write one (access restored) clears it", () => {
    const demoted = auth(auth(writer, "readonly"), "readonly");
    expect(demoted.demoted).toBe(true);
    const restored = auth(demoted, "read-write");
    expect(restored.demoted).toBe(false);
    expect(restored.readOnly).toBe(false);
    expect(collabAllowsEditing(restored)).toBe(true);
    expect(auth(restored, "readonly").demoted).toBe(true); // demoted again
  });

  it("an authentication with no scope counts as read-write (the provider's default), so it never demotes", () => {
    expect(auth(writer, undefined).demoted).toBe(false);
  });

  it("the copy's dirty marker sets demotedUnsaved only while demoted; a read-write authentication clears it", () => {
    const demoted = auth(writer, "readonly");
    const dirty = nextCollabAccess(demoted, { kind: "copy-dirty", dirty: true }).state;
    expect(dirty.demotedUnsaved).toBe(true);
    expect(nextCollabAccess(dirty, { kind: "copy-dirty", dirty: false }).state.demotedUnsaved).toBe(false);
    const same = nextCollabAccess(dirty, { kind: "copy-dirty", dirty: true });
    expect(same.state).toBe(dirty); // no re-render for an unchanged read
    expect(nextCollabAccess(writer, { kind: "copy-dirty", dirty: true }).state.demotedUnsaved).toBe(false);
    expect(auth(dirty, "readonly").demotedUnsaved).toBe(true); // kept until the controller re-reads it
    expect(auth(dirty, "read-write").demotedUnsaved).toBe(false);
  });

  it("acks, syncs and a refetch keep it (only an authentication decides it)", () => {
    const demoted = auth(writer, "readonly");
    for (const event of [
      { kind: "sync-acked" },
      { kind: "synced" },
      { kind: "auth-failed", tokenExpired: false },
    ] as CollabAccessEvent[]) {
      expect(nextCollabAccess(demoted, event).state.demoted).toBe(true);
    }
  });
});

// cccvu/wiki-v2#781 — the server refuses a collab frame it will not apply with a document-level CLOSE (the socket
// stays open, and the provider reports code 1000 for it), so the reason string is the only signal.
describe("collab update refusal (#781)", () => {
  const refused = (rule: string) => `${COLLAB_UPDATE_REFUSED_PREFIX}${rule}`;
  const close = (reason: string | undefined, socketConnected = true) =>
    ({ kind: "server-close", socketConnected, reason }) as const;
  const allEvents = [
    close(undefined),
    close(undefined, false),
    close(refused("mark")),
    close(COLLAB_UPDATE_UNRESOLVED),
    { kind: "auth-failed", tokenExpired: false },
    { kind: "auth-failed", tokenExpired: true },
    { kind: "refresh-failed" },
    { kind: "authenticated", scope: "read-write" },
    { kind: "authenticated", scope: "readonly" },
    { kind: "sync-acked" },
  ] as const;

  it("classifies only the two contract reasons; anything else is an ordinary close", () => {
    expect(classifyCollabCloseReason(refused("root"))).toBe("refused");
    expect(classifyCollabCloseReason(refused("shadow-unavailable"))).toBe(
      "refused",
    );
    expect(classifyCollabCloseReason(COLLAB_UPDATE_UNRESOLVED)).toBe(
      "unresolved",
    );
    for (const other of [
      undefined,
      "",
      "Forbidden",
      "ccc:collab-update-refused", // no rule separator: not the contract
      "ccc:collab-update-unresolved:x",
      "xccc:collab-update-refused:mark",
      ` ${COLLAB_UPDATE_UNRESOLVED}`,
    ]) {
      expect(classifyCollabCloseReason(other)).toBe("other");
    }
  });

  it.each([
    "root",
    "mark",
    "schema",
    "foreign-client",
    "value-depth",
    "shadow-unavailable",
  ])(
    "refused:%s ⇒ detach the provider, stop editing, never reconnect or refetch",
    (rule) => {
      const step = nextCollabAccess(initialCollabAccess, close(refused(rule)));
      expect(step.detach).toBe(true);
      expect(step.disconnectSocket).toBe(true); // #790: the editor's now-empty socket closes too
      expect(step.reconnect).toBe(false);
      expect(step.refreshToken).toBe(false);
      expect(step.state.refused).toBe(true);
      expect(collabAllowsEditing(step.state)).toBe(false);
      // The notice is the UX: the header's "connection lost. Retrying..." indicator would be untrue (nothing retries).
      expect(step.markDisconnected).toBe(false);
    },
  );

  it("refused on a socket that is already closing still detaches (the socket's own reconnect would re-sync it)", () => {
    const step = nextCollabAccess(
      initialCollabAccess,
      close(refused("mark"), false),
    );
    expect(step.detach).toBe(true);
    expect(step.disconnectSocket).toBe(true); // #790: and stays closed (the socket's own retry stops)
    expect(step.reconnect).toBe(false);
    expect(step.state.refused).toBe(true);
  });

  it("refused is final: no later event reconnects, refetches, re-allows editing or changes the state", () => {
    const refusedState = nextCollabAccess(
      initialCollabAccess,
      close(refused("mark")),
    ).state;
    for (const event of allEvents) {
      const step = nextCollabAccess(refusedState, event);
      expect(step.state).toBe(refusedState);
      expect(step.reconnect).toBe(false);
      expect(step.refreshToken).toBe(false);
      expect(step.detach).toBe(false); // already detached
      expect(step.disconnectSocket).toBe(false); // already closed
      expect(step.markDisconnected).toBe(false);
      expect(collabAllowsEditing(step.state)).toBe(false);
    }
  });

  it("the first unresolved reconnects at once, keeps editing, and does not detach", () => {
    const step = nextCollabAccess(
      initialCollabAccess,
      close(COLLAB_UPDATE_UNRESOLVED),
    );
    expect(step.reconnect).toBe(true);
    expect(step.detach).toBe(false);
    expect(step.disconnectSocket).toBe(false); // the reconnect closes and reopens it on its own `disconnect` event
    expect(step.retryAfterMs).toBe(0); // at once, as before #842
    expect(step.refreshToken).toBe(false);
    expect(step.markDisconnected).toBe(false);
    expect(step.state.unresolvedAttempts).toBe(1);
    expect(step.state.refused).toBe(false);
    expect(collabAllowsEditing(step.state)).toBe(true);
  });

  it("the first unresolved on a closing socket leaves the reconnect to the provider but still spends that retry", () => {
    const step = nextCollabAccess(
      initialCollabAccess,
      close(COLLAB_UPDATE_UNRESOLVED, false),
    );
    expect(step.reconnect).toBe(false);
    expect(step.retryAfterMs).toBe(0);
    expect(step.state.unresolvedAttempts).toBe(1);
    // the next one is the first timed retry, whether or not its socket is still open
    for (const connected of [true, false]) {
      const second = nextCollabAccess(
        step.state,
        close(COLLAB_UPDATE_UNRESOLVED, connected),
      );
      expect(second.state.refused).toBe(false);
      expect(second.reconnect).toBe(false);
      expect(second.disconnectSocket).toBe(true);
      expect(second.retryAfterMs).toBe(500);
      expect(second.state.unresolvedAttempts).toBe(2);
    }
  });

  // #842: co-editors who both lost edits in a crash relay each other's structs; a retry lands once the owner's own frame
  // reached the server, which can take more than one round trip. Bounded: no retry helps when no owner ever sends.
  it("is retried 6 times (at once, then 0.5, 1, 2, 4, 8 s, never marking the header), even across re-authentication; the 7th is refused", () => {
    expect(COLLAB_UNRESOLVED_RETRY_MS).toEqual([0, 500, 1_000, 2_000, 4_000, 8_000]);
    let state: CollabAccessState = initialCollabAccess;
    const waits: number[] = [];
    for (let i = 0; i < COLLAB_UNRESOLVED_RETRY_MS.length; i += 1) {
      const step = nextCollabAccess(state, close(COLLAB_UPDATE_UNRESOLVED));
      expect(step.state.refused).toBe(false);
      expect(step.detach).toBe(false);
      expect(step.refreshToken).toBe(false);
      expect(step.markDisconnected).toBe(false); // the closed socket's own status is the truth: it is retrying
      expect(step.state.unresolvedAttempts).toBe(i + 1);
      expect(collabAllowsEditing(step.state)).toBe(true);
      expect(collabAwaitsRetry(step.state)).toBe(true); // the controller's timer redials only while this holds
      if (i === 0) {
        expect([step.reconnect, step.disconnectSocket]).toEqual([true, false]);
      } else {
        expect([step.reconnect, step.disconnectSocket]).toEqual([false, true]); // the retry timer owns the redial
        expect(step.retryMinMs).toBe(step.retryAfterMs / 2); // half to all of the wait, never the 1 s floor
      }
      waits.push(step.retryAfterMs);
      state = step.state;
      // the reconnect re-authenticates (and may even refetch the token first): neither is proof the replay landed
      for (const event of [
        { kind: "auth-failed", tokenExpired: true },
        { kind: "authenticated", scope: "read-write" },
        { kind: "authenticated", scope: "readonly" },
        { kind: "authenticated", scope: "read-write" },
        { kind: "synced" }, // the server's Step2 applied: says nothing about this copy's own
        close(undefined),
      ] as const) {
        state = nextCollabAccess(state, event).state;
        expect(state.unresolvedAttempts).toBe(i + 1);
      }
    }
    expect(waits).toEqual(COLLAB_UNRESOLVED_RETRY_MS);
    const last = nextCollabAccess(state, close(COLLAB_UPDATE_UNRESOLVED));
    expect(last.reconnect).toBe(false);
    expect(last.retryAfterMs).toBe(0);
    expect(last.markDisconnected).toBe(false); // nothing retries any more: the notice speaks, not the header
    expect(last.detach).toBe(true);
    expect(last.disconnectSocket).toBe(true);
    expect(last.state.refused).toBe(true);
    expect(last.state.refusedRule).toBe("unresolved");
    expect(collabRefusalCause(last.state.refusedRule)).toBe("copy");
    expect(collabAllowsEditing(last.state)).toBe(false);
    expect(collabAwaitsRetry(last.state)).toBe(false);
  });

  it("sync-acked (every sent frame applied) resets the budget, so a later unresolved reconnects at once again", () => {
    let state: CollabAccessState = initialCollabAccess;
    for (let i = 0; i < 4; i += 1) {
      state = nextCollabAccess(state, close(COLLAB_UPDATE_UNRESOLVED)).state;
    }
    const authed = nextCollabAccess(state, {
      kind: "authenticated",
      scope: "read-write",
    });
    const acked = nextCollabAccess(authed.state, { kind: "sync-acked" });
    expect(acked.state.unresolvedAttempts).toBe(0);
    expect(collabAwaitsRetry(acked.state)).toBe(false);
    expect(acked.reconnect || acked.refreshToken || acked.detach).toBe(false);
    const later = nextCollabAccess(
      acked.state,
      close(COLLAB_UPDATE_UNRESOLVED),
    );
    expect(later.reconnect).toBe(true);
    expect(later.retryAfterMs).toBe(0);
    expect(later.state.refused).toBe(false);
    expect(later.state.unresolvedAttempts).toBe(1);
  });

  it("sync-acked with no retry pending is a no-op that keeps the same state object (no re-render per ack)", () => {
    const state = { ...initialCollabAccess, readOnly: true, refreshed: true };
    const step = nextCollabAccess(state, { kind: "sync-acked" });
    expect(step.state).toBe(state);
    expect(
      step.reconnect ||
        step.refreshToken ||
        step.detach ||
        step.markDisconnected,
    ).toBe(false);
  });

  it("sync-acked does not reset the #537 token refetch or clear lost/read-only", () => {
    const state = {
      ...initialCollabAccess,
      lost: true,
      readOnly: true,
      refreshed: true,
      unresolvedAttempts: 3,
    };
    const step = nextCollabAccess(state, { kind: "sync-acked" });
    expect(step.state).toEqual({ ...state, unresolvedAttempts: 0 });
  });

  it.each([undefined, "", "Forbidden", "ccc:collab-update-refused"])(
    "an unrelated reason (%s) keeps the #501 behaviour and the same state",
    (reason) => {
      const live = nextCollabAccess(initialCollabAccess, close(reason));
      expect(live).toEqual({
        state: initialCollabAccess,
        reconnect: true,
        refreshToken: false,
        markDisconnected: false,
        detach: false,
        disconnectSocket: false,
        retryAfterMs: 0,
        retryMinMs: COLLAB_RETRY_MIN_MS,
      });
      expect(live.state).toBe(initialCollabAccess);
      const dead = nextCollabAccess(initialCollabAccess, close(reason, false));
      expect(dead.reconnect).toBe(false);
      expect(dead.detach).toBe(false);
    },
  );

  it("no #501/#537 path detaches", () => {
    for (const event of allEvents.filter(
      (e) => e.kind !== "server-close" || e.reason === undefined,
    )) {
      expect(nextCollabAccess(initialCollabAccess, event).detach).toBe(false);
    }
  });
});

describe("collab token expiry (the refreshed token, not the one captured at mount)", () => {
  const now = 1_000_000_000_000; // ms
  const stale = jwt(now / 1000 - 60); // the mount-time token, already expired in a long-open tab
  const fresh = jwt(now / 1000 + 3600); // what a refresh wrote to remote.configuration.token

  it("prefers the provider's configured (refreshed) token over the mount-time one", () => {
    expect(currentCollabToken(fresh, stale)).toBe(fresh);
    expect(currentCollabToken(null, stale)).toBe(stale);
    expect(currentCollabToken(() => "x", stale)).toBe(stale); // a function token: fall back
  });

  it("a refusal with a fresh refreshed token is NOT an expiry — so it reaches the lost state instead of looping", () => {
    const token = currentCollabToken(fresh, stale);
    expect(isCollabTokenExpired(token, now)).toBe(false);
    const event = {
      kind: "auth-failed" as const,
      tokenExpired: isCollabTokenExpired(token, now),
    };
    // #537: one refetch, then lost — bounded, never a refetch loop.
    const first = nextCollabAccess(initialCollabAccess, event);
    expect(first.state.lost).toBe(false);
    expect(nextCollabAccess(first.state, event).state.lost).toBe(true);
  });

  it("an expired, missing or unreadable token is an expiry (refresh it)", () => {
    expect(isCollabTokenExpired(stale, now)).toBe(true);
    expect(isCollabTokenExpired(undefined, now)).toBe(true);
    expect(isCollabTokenExpired("not-a-jwt", now)).toBe(true);
  });

  it("the boundary: exp exactly now is expired, one millisecond earlier is not", () => {
    expect(isCollabTokenExpired(jwt(now / 1000), now)).toBe(true);
    expect(isCollabTokenExpired(jwt(now / 1000), now - 1)).toBe(false);
    expect(isCollabTokenExpired(jwt(now / 1000 + 1), now)).toBe(false);
  });

  it("a non-numeric or missing exp is an expiry (refresh it, never read it as valid)", () => {
    expect(isCollabTokenExpired(jwt("9999999999" as unknown as number), now)).toBe(true);
    expect(isCollabTokenExpired(jwt(null as unknown as number), now)).toBe(true);
    expect(isCollabTokenExpired("e30.e30.sig", now)).toBe(true); // an empty payload: no exp claim
  });
});

// cccvu/wiki-v2#790 — the server's ws closes a socket whose frame exceeds its maxPayload with 1009. The provider would
// reconnect and resend the same frame every second, forever, so that close is a refusal like the guard's.
describe("a socket close with 1009 (a frame over the server's maxPayload) (#790)", () => {
  const rawClose = (code: number | undefined, reason = "") =>
    ({ kind: "server-close", socketConnected: false, reason, code }) as const;

  it("is refused: detach, stop editing, the too-big notice (#810: Discard first), never reconnect or refetch", () => {
    expect(WS_CLOSE_MESSAGE_TOO_BIG).toBe(1009);
    expect(classifyCollabCloseReason("", 1009)).toBe("refused");
    for (const step of [
      nextCollabAccess(initialCollabAccess, rawClose(1009)),
      nextCollabAccess(initialCollabAccess, rawClose(1009, "Max payload size exceeded")),
      // a 1009 wins over any reason, even a try-later one
      nextCollabAccess(initialCollabAccess, rawClose(1009, "ccc:collab-try-later")),
    ]) {
      expect(step.detach).toBe(true);
      expect(step.reconnect).toBe(false);
      expect(step.refreshToken).toBe(false);
      expect(step.markDisconnected).toBe(false);
      expect(step.retryAfterMs).toBe(0);
      expect(step.state.refused).toBe(true);
      expect(step.state.refusalKind).toBe("too-big");
      expect(collabAllowsEditing(step.state)).toBe(false);
    }
  });

  // #810: only a 1009 says "too big"; every other refusal keeps Reload in the notice (anti-vacuity).
  it("no other refusal is too big, and refused stays final", () => {
    const others = [
      nextCollabAccess(initialCollabAccess, {
        kind: "server-close",
        socketConnected: true,
        reason: `${COLLAB_UPDATE_REFUSED_PREFIX}mark`,
        code: 1000,
      }),
      nextCollabAccess(
        { ...initialCollabAccess, unresolvedAttempts: COLLAB_UNRESOLVED_RETRY_MS.length },
        { kind: "server-close", socketConnected: true, reason: COLLAB_UPDATE_UNRESOLVED },
      ),
    ];
    for (const step of others) {
      expect(step.state.refused).toBe(true);
      expect(step.state.refusalKind).toBe("generic");
    }
    const tooBig = nextCollabAccess(initialCollabAccess, rawClose(1009)).state;
    expect(nextCollabAccess(tooBig, { kind: "authenticated", scope: "read-write" }).state).toBe(tooBig);
    expect(initialCollabAccess.refusalKind).toBe("generic");
  });

  it.each([1000, 1001, 1006, 1011, 4408, 4422, undefined])(
    "any other raw socket close (%s) stays an ordinary close the provider recovers from",
    (code) => {
      expect(classifyCollabCloseReason("", code)).toBe("other");
      const step = nextCollabAccess(initialCollabAccess, rawClose(code));
      expect(step).toEqual({
        state: initialCollabAccess,
        reconnect: false,
        refreshToken: false,
        markDisconnected: false,
        detach: false,
        disconnectSocket: false,
        retryAfterMs: 0,
        retryMinMs: COLLAB_RETRY_MIN_MS,
      });
    },
  );

  it("a per-document CLOSE (code 1000) is still judged by its reason alone", () => {
    expect(
      nextCollabAccess(initialCollabAccess, {
        kind: "server-close",
        socketConnected: true,
        reason: "Server closed the connection",
        code: 1000,
      }).reconnect,
    ).toBe(true);
    expect(classifyCollabCloseReason(COLLAB_UPDATE_UNRESOLVED, 1000)).toBe(
      "unresolved",
    );
  });
});

// cccvu/wiki-v2#790 — only a refusal closes the socket: every other step keeps it (reconnect and token refresh need it).
describe("disconnectSocket", () => {
  it("is false for every event that is neither a refusal, a loss, a try-later nor a token refetch", () => {
    const events: CollabAccessEvent[] = [
      { kind: "server-close", socketConnected: true },
      { kind: "server-close", socketConnected: false, code: 1006 },
      { kind: "server-close", socketConnected: false, code: 4401 },
      { kind: "server-close", socketConnected: true, reason: COLLAB_UPDATE_UNRESOLVED },
      { kind: "authenticated", scope: "read-write" },
      { kind: "sync-acked" },
    ];
    for (const event of events) {
      expect([event, nextCollabAccess(initialCollabAccess, event).disconnectSocket]).toEqual([event, false]);
    }
  });

  // #810: the server closes a refused socket (4401) right after its PermissionDenied, and the provider
  // would reconnect it after a fixed 1 s with the OLD token, racing the refetch (a refused retry that then reads as
  // lost, and an extra pre-auth slot and auth-rate token). So every refetch closes the socket first.
  it("every token refetch (an expiry, or the first other refusal) closes the socket and is not lost", () => {
    for (const [prev, event] of [
      [initialCollabAccess, { kind: "auth-failed", tokenExpired: true }],
      [initialCollabAccess, { kind: "auth-failed", tokenExpired: false }],
      [{ ...initialCollabAccess, refreshed: true }, { kind: "auth-failed", tokenExpired: true }],
      [initialCollabAccess, { kind: "auth-failed", tokenExpired: false, reason: "permission-denied" }],
    ] as [CollabAccessState, CollabAccessEvent][]) {
      const step = nextCollabAccess(prev, event);
      expect([event, step.refreshToken, step.disconnectSocket]).toEqual([event, true, true]);
      expect(step.state.lost).toBe(false);
      expect(step.markDisconnected).toBe(false);
      expect(step.retryAfterMs).toBe(0);
      expect(step.detach).toBe(false);
    }
    // a step that does NOT refetch never closes the socket for it (anti-vacuity for the rule above)
    for (const event of [
      { kind: "authenticated", scope: "read-write" },
      { kind: "sync-acked" },
      { kind: "server-close", socketConnected: true },
    ] as CollabAccessEvent[]) {
      const step = nextCollabAccess(initialCollabAccess, event);
      expect(step.refreshToken).toBe(false);
      expect(step.disconnectSocket).toBe(false);
    }
  });

  // #790: the server closes a socket right after refusing its authentication and counts every unauthenticated socket
  // in a process-wide pool. A lost editor that kept reconnecting at the provider's pace (about once a second) would
  // hold a slot of that pool for as long as the tab stayed open, so a loss closes the socket and retries slowly.
  it("a loss (a second refusal, or a refetch that fails) closes the socket and retries after COLLAB_LOST_RETRY_MS, never refused", () => {
    const refetched = nextCollabAccess(initialCollabAccess, { kind: "auth-failed", tokenExpired: false });
    expect(refetched.refreshToken).toBe(true); // the first refusal refetches the token once (#537)
    expect(refetched.retryAfterMs).toBe(0); // ... and is not a loss (its socket closes only for the refetch, #810)
    for (const step of [
      nextCollabAccess(refetched.state, { kind: "auth-failed", tokenExpired: false }),
      nextCollabAccess(initialCollabAccess, { kind: "refresh-failed" }),
    ]) {
      expect(step.state.lost).toBe(true);
      expect(step.state.refused).toBe(false);
      expect(step.markDisconnected).toBe(true);
      expect(step.disconnectSocket).toBe(true);
      expect(step.detach).toBe(false); // the provider stays attached, so a later authentication recovers it
      expect(step.retryAfterMs).toBe(COLLAB_LOST_RETRY_MS);
      expect(COLLAB_LOST_RETRY_MS).toBeGreaterThanOrEqual(30_000);
      // the retry is judged like any other open: a later authentication clears the loss
      const back = nextCollabAccess(step.state, { kind: "authenticated", scope: "read-write" });
      expect(collabAllowsEditing(back.state)).toBe(true);
    }
    // a refusal on the retry, after the one refetch was spent, is a loss again (no refetch loop)
    const lost = nextCollabAccess(refetched.state, { kind: "auth-failed", tokenExpired: false });
    const again = nextCollabAccess(lost.state, { kind: "auth-failed", tokenExpired: false });
    expect(again.retryAfterMs).toBe(COLLAB_LOST_RETRY_MS);
    expect(again.refreshToken).toBe(false);
    // no other step schedules a retry
    for (const event of [
      { kind: "server-close", socketConnected: true },
      { kind: "authenticated", scope: "read-write" },
      { kind: "sync-acked" },
    ] as CollabAccessEvent[]) {
      expect(nextCollabAccess(initialCollabAccess, event).retryAfterMs).toBe(0);
    }
  });

  it("is true for a 1009 socket close (a frame over the server's maxPayload)", () => {
    const step = nextCollabAccess(initialCollabAccess, {
      kind: "server-close",
      socketConnected: false,
      code: WS_CLOSE_MESSAGE_TOO_BIG,
    });
    expect(step.disconnectSocket).toBe(true);
  });
});

// The ledger-echo case (#781): the notice's copy follows the rule the server refused on, so the state keeps
// it (`refusedRule`) instead of only "refused"; `collab-refusal-cause.ts` maps it to a cause.
describe("the refused rule (refusedRule)", () => {
  const refusedClose = (rule: string, code?: number) =>
    ({
      kind: "server-close",
      socketConnected: true,
      reason: `${COLLAB_UPDATE_REFUSED_PREFIX}${rule}`,
      code,
    }) as const;

  it("is null before any refusal", () => {
    expect(initialCollabAccess.refusedRule).toBeNull();
  });

  it.each(["root", "schema", "shadow-unavailable", "client-ids", "cross-list"])(
    "a refusal on %s records that rule (a document CLOSE or a raw 4422 close with the reason)",
    (rule) => {
      for (const code of [undefined, 1000, 4422]) {
        const step = nextCollabAccess(initialCollabAccess, refusedClose(rule, code));
        expect(step.state.refused).toBe(true);
        expect(step.state.refusedRule).toBe(rule);
        expect(step.state.refusalKind).toBe("generic");
      }
    },
  );

  it("a 1009 records no rule (the notice's too-big copy decides), whatever its reason says", () => {
    const step = nextCollabAccess(initialCollabAccess, refusedClose("schema", 1009));
    expect(step.state.refusalKind).toBe("too-big");
    expect(step.state.refusedRule).toBeNull();
  });

  it('an unresolved past its retries records "unresolved" (a client-made value: the server never sends it with the prefix)', () => {
    const unresolved = {
      kind: "server-close",
      socketConnected: true,
      reason: COLLAB_UPDATE_UNRESOLVED,
    } as const;
    let state: CollabAccessState = initialCollabAccess;
    for (let i = 0; i < COLLAB_UNRESOLVED_RETRY_MS.length; i += 1) {
      state = nextCollabAccess(state, unresolved).state;
      expect(state.refused).toBe(false);
      expect(state.refusedRule).toBeNull();
    }
    const refused = nextCollabAccess(state, unresolved);
    expect(refused.state.refused).toBe(true);
    expect(refused.state.refusedRule).toBe("unresolved");
  });

  it("refusedRuleOf takes only the contract prefix", () => {
    expect(refusedRuleOf(`${COLLAB_UPDATE_REFUSED_PREFIX}root`)).toBe("root");
    expect(refusedRuleOf(COLLAB_UPDATE_REFUSED_PREFIX)).toBe("");
    for (const other of [
      undefined,
      "",
      "ccc:collab-update-refused", // no separator
      "xccc:collab-update-refused:root",
      COLLAB_UPDATE_UNRESOLVED,
    ]) {
      expect(refusedRuleOf(other)).toBeNull();
    }
  });

  it("the incident: a refusal on root is the copy cause, never the change cause", () => {
    expect(
      collabRefusalCause(refusedRuleOf(`${COLLAB_UPDATE_REFUSED_PREFIX}root`)),
    ).toBe("copy");
  });
});

describe("collabRefusalCause", () => {
  it.each([
    ["root", "copy"],
    ["foreign-client", "copy"],
    ["client-ids", "copy"],
    ["unresolved", "copy"],
    ["schema", "change"],
    ["number-attr", "change"],
    ["conflict-scan", "change"],
    ["delete-order", "change"],
    ["internal", "other"],
    ["shadow-unavailable", "other"],
    ["stateless", "other"],
    ["auth", "other"],
    ["awareness", "other"],
    ["cross-list", "other"],
    ["parent-split", "other"],
    ["keyed-split", "other"],
  ])("%s → %s", (rule, cause) => {
    expect(collabRefusalCause(rule)).toBe(cause);
  });

  // An unknown, missing or hostile rule gets the generic copy, and never reaches an object prototype.
  it.each([
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
    "",
    "ROOT",
    "root ",
    "mark",
    "a-rule-a-newer-server-adds",
  ])("unknown %j → other", (rule) => {
    expect(collabRefusalCause(rule)).toBe("other");
  });

  it("no rule → other", () => {
    expect(collabRefusalCause(null)).toBe("other");
    expect(collabRefusalCause(undefined)).toBe("other");
  });

  it("#847: the client's local-copy rule → copy (the stored-copy notice)", () => {
    expect(COLLAB_LOCAL_COPY_RULE).toBe("client:local-copy");
    expect(collabRefusalCause(COLLAB_LOCAL_COPY_RULE)).toBe("copy");
  });
});

// cccvu/wiki-v2#810 — the wiring in page-editor.tsx (seam 169) is one controller (collab-access-controller.ts,
// tested with the real 4.7.1 provider in collab-access-controller.test.ts); these scans pin only what stays in the seam.
describe("page-editor wiring", () => {
  const source = readFileSync(
    join(__dirname, "..", "editor", "page-editor.tsx"),
    "utf8",
  );
  it("builds one controller per provider pair, binds the provider, and destroys the controller on unmount", () => {
    expect(source).toMatch(/const access = createCollabAccessController\(\{\s*socket,/);
    expect(source).toMatch(/access\.bind\(remote\);/);
    expect(source).toMatch(/collabAccessRef\.current = access;/);
    expect(source).toMatch(/return \(\) => \{\s*collabAccessRef\.current\?\.destroy\(\);/);
    // the rules live in the controller: no second copy of them in the seam
    expect(source).not.toMatch(/nextCollabAccess|onAuthenticationFailed|lostRetry/);
  });

  it("a refused editor is never re-attached and the visibility effect never reconnects it", () => {
    expect(source).toMatch(
      /if \(!providersReady \|\| !providersRef\.current\) return;\s*if \(collabAccessRef\.current\?\.state\.refused\) return;/,
    );
    expect(source).toMatch(
      /if \(!collabAccessRef\.current\?\.state\.refused\) providersRef\.current\?\.remote\.attach\(\);/,
    );
  });

  // #810: the visibility effect undoes only a close (its own idle close, or the
  // controller's lost/try-later close), never a provider that is already retrying with its own backoff.
  it("the visibility effect reconnects only a socket nothing is retrying", () => {
    expect(source).toMatch(
      /if \(reopensOnVisible\(documentState, yjsConnectionStatus, socket\)\) \{\s*resetIdle\(\);\s*socket\.connect\(\);\s*\}\s*\}, \[isIdle, documentState, providersReady, resetIdle\]\);/,
    );
  });

  it("the notices are told the access state, the epoch and how to clear the local copy", () => {
    expect(source).toMatch(
      /<CollabPageNotices[^>]*\s+access=\{collabAccess\}\s+epoch=\{collabEpoch\}\s+passive=\{[^}]*\}\s+canEdit=\{editable\}\s+showsLocalCopy=\{!showStatic\}\s+clearLocalCopy=\{\(\) => clearLocalCollabCopy\(providersRef\.current\?\.local\)\}/,
    );
    expect(source).not.toMatch(/collabAccess\.refused &&/); // the notice decides what shows (a clean epoch switch shows none)
  });

  // #827: the copy, the socket and the controller claim the same epoch, and a new epoch rebuilds all three.
  it("names the local copy and the socket by the epoch, hands it to the controller, and rebuilds on a switch", () => {
    expect(source).toMatch(
      /const collabEpoch = useCollabEpoch\(pageId, collabAccess, collabAccessRef, \(\) => setProvidersReady\(false\), currentUser\?\.user\.id\);/,
    );
    expect(source).toMatch(
      /new IndexeddbPersistence\(claimCollabLocalCopy\(collabLocalCopyName\(pageId, collabEpoch\.epoch, currentUser\?\.user\.id\)\), ydoc\)/,
    );
    expect(source).toMatch(/url: withCollabTables\(withCollabEpoch\(collaborationURL, collabEpoch\.epoch\)\),/); // + #999's flag
    expect(source).toMatch(/epoch: collabEpoch\.epoch, \/\/ CCC \(#827\)\s*local,\s*ownerId: currentUser\?\.user\.id, \/\/ CCC \(wiki-v2 #867\)[^\n]*\n\s*\}\);/);
    expect(source).toMatch(/\}, \[pageId, collabEpoch\.epoch\]\);/);
    // the Hocuspocus document name is not the copy's: it stays page.<id> at every epoch
    expect(source).toMatch(/const documentName = `page\.\$\{pageId\}`;/);
    expect(source).toMatch(/name: documentName,/);
  });

  // #867: the copy is the signed-in user's, and that user is THIS load's /users/me answer: `currentUser` is the atom
  // UserProvider stored from it, and UserProvider renders no child (no editor) before that store and the boot sweep.
  it("opens only the signed-in user's copy: the owner is the atom UserProvider stores from this load's /users/me", () => {
    expect(source.match(/new IndexeddbPersistence\(/g)).toHaveLength(1); // the one open site
    expect(source).toMatch(/const \[currentUser\] = useAtom\(currentUserAtom\);/);
    const provider = readFileSync(join(__dirname, "../user/user-provider.tsx"), "utf8");
    expect(provider).toMatch(/setCurrentUser\(data\);\s*setStored\(true\);/);
    expect(provider).toMatch(/const swept = useCollabCopyBootSweep\(data\?\.user\?\.id\);/);
    expect(provider).toMatch(/if \(!stored \|\| !currentUser \|\| !swept\) \{\s*return <><\/>;\s*\}\s*return <>\{children\}<\/>;/);
  });

  // The ledger-echo case: the notice's copy, its role and its Discard wording follow the refusal and the view.
  it("the refusal notice gets the rule's cause, passive outside Edit mode, whether the user can edit (#845), and whether this browser's copy is shown", () => {
    // the cause comes from `refusedRule` inside CollabPageNotices (collab-refusal-notice.test.tsx pins it)
    expect(source).toMatch(
      /<CollabPageNotices[^\n]*\n\s*access=\{collabAccess\}\s*epoch=\{collabEpoch\}\s*passive=\{!\(editable && currentPageEditMode === PageEditMode\.Edit\)\}\s*canEdit=\{editable\}\s*showsLocalCopy=\{!showStatic\}/,
    );
  });

  // collab-header-status.test.ts drives the rule through the real provider; these pin that page-editor applies it.
  it("the header status goes through collabHeaderStatus: the 7.5 s check and a refusal effect", () => {
    expect(source).toMatch(
      /setTimeout\(\(\) => \{\s*if \(yjsConnectionStatus === WebSocketStatus\.Connecting \|\| !isSynced\) \{\s*setYjsConnectionStatus\(collabHeaderStatus\(WebSocketStatus\.Disconnected, collabAccess\.refused\)\);[^\n]*\n\s*\}\s*\}, 7500\);\s*return \(\) => clearTimeout\(timeout\);\s*\}, \[yjsConnectionStatus, isSynced, collabAccess\.refused\]\);/,
    );
    expect(source).toMatch(
      /useEffect\(\(\) => \{\s*const next = collabHeaderStatus\(yjsConnectionStatus, collabAccess\.refused\);\s*if \(next !== yjsConnectionStatus\) setYjsConnectionStatus\(next\);\s*\}, \[yjsConnectionStatus, collabAccess\.refused\]\);/,
    );
    // no other path writes "disconnected" to the header except the controller's markDisconnected (never on a refusal)
    expect(source.match(/setYjsConnectionStatus\(WebSocketStatus\.Disconnected\)/g)).toHaveLength(1);
    expect(source).toMatch(
      /markDisconnected: \(\) =>\s*setYjsConnectionStatus\(WebSocketStatus\.Disconnected\),/,
    );
  });
});

// cccvu/wiki-v2#810 — the server's "try later" answers are a bounded, slowed retry: never the #537 refetch,
// never lost, never refused, still editable; the wait grows to COLLAB_LOST_RETRY_MS and a completed sync resets it
// (#827).
describe("try later (#810)", () => {
  const tryLaterEvents: [string, CollabAccessEvent][] = [
    ["auth refused: auth rate", { kind: "auth-failed", tokenExpired: false, reason: "ccc:collab-auth-rate-limited" }],
    ["auth refused: connections", { kind: "auth-failed", tokenExpired: false, reason: "ccc:collab-user-connections" }],
    // a rate-limited refusal implies the token verified: it is try-later even when the token reads expired
    ["auth refused: auth rate, expired", { kind: "auth-failed", tokenExpired: true, reason: "ccc:collab-auth-rate-limited" }],
    ["socket close 4429", { kind: "server-close", socketConnected: false, code: 4429, reason: "ccc:collab-user-connections" }],
    ["socket close 1013", { kind: "server-close", socketConnected: false, code: 1013, reason: "ccc:collab-try-later" }],
    // the drain closes 1013 with whatever reason ws gives it
    ["socket close 1013, other reason", { kind: "server-close", socketConnected: false, code: 1013, reason: "Try Again Later" }],
    ["socket close 4429, no reason", { kind: "server-close", socketConnected: false, code: 4429 }],
    ["document CLOSE: connections", { kind: "server-close", socketConnected: true, code: 1000, reason: "ccc:collab-user-connections" }],
    ["document CLOSE: try later", { kind: "server-close", socketConnected: true, code: 1000, reason: "ccc:collab-try-later" }],
  ];

  it.each(tryLaterEvents)("%s ⇒ close the socket, show disconnected, retry later; no refetch, not lost, editable", (_, event) => {
    const prev = { ...initialCollabAccess, refreshed: true };
    const step = nextCollabAccess(prev, event);
    expect(step.state.refused).toBe(false);
    expect(step.state.lost).toBe(false);
    expect(step.state.refreshed).toBe(true); // untouched
    expect(step.state.tryLaterAttempts).toBe(1);
    expect(step.detach).toBe(false);
    expect(step.refreshToken).toBe(false);
    expect(step.reconnect).toBe(false);
    expect(step.disconnectSocket).toBe(true);
    expect(step.markDisconnected).toBe(true);
    expect(step.retryAfterMs).toBe(COLLAB_TRY_LATER_BASE_MS);
    expect(collabAllowsEditing(step.state)).toBe(true);
    expect(collabAwaitsRetry(step.state)).toBe(true);
    // and from the initial state too (a try-later never spends the #537 refetch)
    expect(nextCollabAccess(initialCollabAccess, event).state.refreshed).toBe(false);
  });

  it("repeated try-laters wait longer each time, capped at COLLAB_LOST_RETRY_MS; a completed sync resets the wait (#827)", () => {
    let state: CollabAccessState = initialCollabAccess;
    const waits: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const step = nextCollabAccess(state, tryLaterEvents[i % tryLaterEvents.length][1]);
      state = step.state;
      waits.push(step.retryAfterMs);
      expect(collabAllowsEditing(state)).toBe(true);
    }
    expect(waits.slice(0, 5)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000]);
    for (let i = 1; i < waits.length; i += 1) expect(waits[i]).toBeGreaterThanOrEqual(waits[i - 1]);
    expect(Math.max(...waits)).toBe(COLLAB_LOST_RETRY_MS);
    // #827: an authentication does not reset it (a load that trips is refused after it); a sync does
    const authed = nextCollabAccess(state, { kind: "authenticated", scope: "read-write" });
    expect(authed.state.tryLaterAttempts).toBe(state.tryLaterAttempts);
    expect(nextCollabAccess(authed.state, tryLaterEvents[0][1]).retryAfterMs).toBe(COLLAB_LOST_RETRY_MS);
    const back = nextCollabAccess(authed.state, { kind: "synced" });
    expect(back.state.tryLaterAttempts).toBe(0);
    expect(collabAwaitsRetry(back.state)).toBe(false);
    expect(nextCollabAccess(back.state, tryLaterEvents[0][1]).retryAfterMs).toBe(COLLAB_TRY_LATER_BASE_MS);
    // a huge count never overflows the wait
    expect(
      nextCollabAccess({ ...initialCollabAccess, tryLaterAttempts: 10_000 }, tryLaterEvents[0][1]).retryAfterMs,
    ).toBe(COLLAB_LOST_RETRY_MS);
  });

  it("a try-later while lost keeps the editor lost (only an authentication clears it)", () => {
    const step = nextCollabAccess({ ...initialCollabAccess, lost: true, refreshed: true }, tryLaterEvents[0][1]);
    expect(step.state.lost).toBe(true);
    expect(collabAllowsEditing(step.state)).toBe(false);
    expect(step.refreshToken).toBe(false);
  });

  // Anti-vacuity: the classes next door keep their own paths.
  it.each([
    ["permission-denied", "permission-denied"],
    ["no reason", undefined],
    ["a lookalike", "ccc:collab-auth-rate-limitedx"],
    ["a prefix", "ccc:collab-user-connection"],
    ["the close-only reason", "ccc:collab-try-later"],
  ])("an auth refusal with %s keeps the #537 path (refetch once, then lost)", (_, reason) => {
    const first = nextCollabAccess(initialCollabAccess, { kind: "auth-failed", tokenExpired: false, reason });
    expect(first.refreshToken).toBe(true);
    expect(first.state.tryLaterAttempts).toBe(0);
    const second = nextCollabAccess(first.state, { kind: "auth-failed", tokenExpired: false, reason });
    expect(second.state.lost).toBe(true);
    expect(second.retryAfterMs).toBe(COLLAB_LOST_RETRY_MS);
  });

  it("classifies only the try-later codes and reasons; the close-only reasons are not auth reasons", () => {
    expect(classifyCollabCloseReason(undefined, 1013)).toBe("try-later");
    expect(classifyCollabCloseReason("", 4429)).toBe("try-later");
    expect(classifyCollabCloseReason("ccc:collab-try-later", 1000)).toBe("try-later");
    expect(classifyCollabCloseReason("ccc:collab-user-connections")).toBe("try-later");
    for (const [reason, code] of [
      ["ccc:collab-auth-rate-limited", 1000], // an auth refusal reason, never a close reason
      ["ccc:collab-try-laterx", 1000],
      ["", 4401],
      ["", 1012],
      ["", 4428],
    ] as [string, number][]) {
      expect([reason, code, classifyCollabCloseReason(reason, code)]).toEqual([reason, code, "other"]);
    }
    // a refusal reason wins over a try-later code
    expect(classifyCollabCloseReason(`${COLLAB_UPDATE_REFUSED_PREFIX}mark`, 1013)).toBe("refused");
  });

  it("a refused editor ignores try-later", () => {
    const refused = { ...initialCollabAccess, refused: true };
    const step = nextCollabAccess(refused, tryLaterEvents[0][1]);
    expect(step.state).toBe(refused);
    expect(step.disconnectSocket || step.markDisconnected || step.retryAfterMs > 0).toBe(false);
    expect(collabAwaitsRetry({ ...refused, tryLaterAttempts: 3, lost: true, unresolvedAttempts: 2 })).toBe(false);
  });
});

describe("collabRetryDelay (#810)", () => {
  it("is between half and all of the wait, never below COLLAB_RETRY_MIN_MS", () => {
    expect(collabRetryDelay(60_000, () => 0)).toBe(30_000);
    expect(collabRetryDelay(60_000, () => 1)).toBe(60_000);
    expect(collabRetryDelay(5_000, () => 0.5)).toBe(3_750);
    expect(collabRetryDelay(1_000, () => 0)).toBe(COLLAB_RETRY_MIN_MS);
    expect(collabRetryDelay(5_000, () => 7)).toBe(5_000); // a bad random source is clamped
    expect(collabRetryDelay(5_000, () => -1)).toBe(2_500);
    // #842: a step may lower the floor (the unresolved schedule's sub-second waits keep their jitter)
    expect(collabRetryDelay(500, () => 0, 250)).toBe(250);
    expect(collabRetryDelay(500, () => 1, 250)).toBe(500);
    expect(collabRetryDelay(1_000, () => 0, 500)).toBe(500);
    for (let i = 0; i < 200; i += 1) {
      const d = collabRetryDelay(5_000);
      expect(d).toBeGreaterThanOrEqual(2_500);
      expect(d).toBeLessThanOrEqual(5_000);
    }
  });
});

// cccvu/wiki-v2#827 — the page-level answers: a compacted lineage, a compaction in progress, a load in debt, and the
// update guard's Discard-first rules.
describe("#827 epoch, compaction and the Discard-first rules", () => {
  const close = (reason: string, code = 1000, socketConnected = true) =>
    ({ kind: "server-close", socketConnected, reason, code }) as const;
  const denied = (reason: string) =>
    ({ kind: "auth-failed", tokenExpired: false, reason }) as const;

  it.each([
    ["a document CLOSE", close(`${COLLAB_EPOCH_STALE_PREFIX}3`)],
    ["a socket close 4422", close(`${COLLAB_EPOCH_STALE_PREFIX}3`, 4422, false)],
    ["an auth refusal", denied(`${COLLAB_EPOCH_STALE_PREFIX}3`)],
  ] as [string, CollabAccessEvent][])(
    "an epoch-stale refusal in %s detaches, closes for good and names the new epoch (never retried, refetched or lost)",
    (_, event) => {
      const step = nextCollabAccess(initialCollabAccess, event, 1);
      expect(step.state.refused).toBe(true);
      expect(step.state.refusalKind).toBe("compacted");
      expect(step.state.epochChangedTo).toBe(3);
      expect(step.detach).toBe(true);
      expect(step.disconnectSocket).toBe(true);
      expect(step.reconnect || step.refreshToken || step.markDisconnected).toBe(false);
      expect(step.retryAfterMs).toBe(0);
      expect(step.state.lost).toBe(false);
      expect(collabAllowsEditing(step.state)).toBe(false); // the old copy stays read-only
      // final: nothing later reopens it or changes the epoch
      expect(nextCollabAccess(step.state, { kind: "synced" }, 1).state).toBe(step.state);
      expect(nextCollabAccess(step.state, close(`${COLLAB_EPOCH_STALE_PREFIX}4`), 1).state).toBe(step.state);
    },
  );

  // Switching to the epoch this copy already claims would reconnect into the same answer, forever.
  it.each([
    ["this copy's own epoch", `${COLLAB_EPOCH_STALE_PREFIX}2`],
    ["a malformed epoch", `${COLLAB_EPOCH_STALE_PREFIX}02`],
    ["no epoch", COLLAB_EPOCH_STALE_PREFIX],
  ])("an epoch-stale refusal naming %s is an ordinary (generic) refusal, with no epoch to switch to", (_, reason) => {
    for (const event of [close(reason), denied(reason)]) {
      const step = nextCollabAccess(initialCollabAccess, event, 2);
      if (event.kind === "auth-failed" && parseEpochStaleReason(reason) === null) {
        // an unreadable reason on an auth refusal is not ours to judge: the #537 path
        expect(step.refreshToken).toBe(true);
        continue;
      }
      expect(step.state.refused).toBe(true);
      expect(step.state.refusalKind).toBe("generic");
      expect(step.state.epochChangedTo).toBeNull();
      expect(step.detach).toBe(true);
    }
  });

  it("an epoch-stale reason is classified before the refused prefix it shares; the epoch is a plain number", () => {
    expect(COLLAB_EPOCH_STALE_PREFIX.startsWith(COLLAB_UPDATE_REFUSED_PREFIX)).toBe(true);
    expect(classifyCollabCloseReason(`${COLLAB_EPOCH_STALE_PREFIX}7`, 1000)).toBe("epoch");
    expect(classifyCollabCloseReason(`${COLLAB_EPOCH_STALE_PREFIX}x`, 1000)).toBe("epoch");
    expect(classifyCollabCloseReason(`${COLLAB_UPDATE_REFUSED_PREFIX}epoch`, 1000)).toBe("refused");
    expect(parseEpochStaleReason(`${COLLAB_EPOCH_STALE_PREFIX}7`)).toBe(7);
    for (const bad of [undefined, "", "7", `${COLLAB_EPOCH_STALE_PREFIX}-1`, `${COLLAB_EPOCH_STALE_PREFIX}1.5`, `${COLLAB_EPOCH_STALE_PREFIX}1234567890123456`]) {
      expect(parseEpochStaleReason(bad)).toBeNull();
    }
  });

  it.each([
    ["frame-too-large", "too-big"],
    ["apply-deadline", "too-complex"],
    ["page-full", "page-full"],
    ["mark", "generic"],
    ["frame-too-large-x", "generic"],
  ])("refused rule %s ⇒ the %s notice", (rule, kind) => {
    const step = nextCollabAccess(initialCollabAccess, close(`${COLLAB_UPDATE_REFUSED_PREFIX}${rule}`));
    expect(step.state.refused).toBe(true);
    expect(step.state.refusalKind).toBe(kind);
    expect(step.detach).toBe(true);
    expect(collabRefusalKind(`${COLLAB_UPDATE_REFUSED_PREFIX}${rule}`)).toBe(kind);
  });

  it.each([
    ["a socket close 1013", close(COLLAB_PAGE_COMPACTING_REASON, 1013, false)],
    ["a document CLOSE", close(COLLAB_PAGE_COMPACTING_REASON)],
    ["a load refused (permission denied)", denied(COLLAB_PAGE_COMPACTING_REASON)],
  ] as [string, CollabAccessEvent][])(
    "compacting in %s: read-only, retry after 2 s, never detached, refetched or lost",
    (_, event) => {
      const step = nextCollabAccess({ ...initialCollabAccess, refreshed: true }, event);
      expect(step.state.compacting).toBe(true);
      expect(collabAllowsEditing(step.state)).toBe(false);
      expect(collabAwaitsRetry(step.state)).toBe(true);
      expect(step.retryAfterMs).toBe(COLLAB_COMPACTING_BASE_MS);
      expect(step.disconnectSocket).toBe(true);
      expect(step.markDisconnected).toBe(true);
      expect(step.detach || step.refreshToken || step.reconnect).toBe(false);
      expect(step.state.refused || step.state.lost).toBe(false);
      expect(step.state.refreshed).toBe(true); // untouched
    },
  );

  it("compacting waits 2, 4, 8 ... s up to COLLAB_LOST_RETRY_MS, survives an authentication, and a sync ends it", () => {
    let state: CollabAccessState = initialCollabAccess;
    const waits: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const step = nextCollabAccess(state, close(COLLAB_PAGE_COMPACTING_REASON, 1013, false));
      state = step.state;
      waits.push(step.retryAfterMs);
      state = nextCollabAccess(state, { kind: "authenticated", scope: "read-write" }).state;
      expect(state.compacting).toBe(true); // the load comes after the authentication
    }
    expect(waits).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
    const synced = nextCollabAccess(state, { kind: "synced" }).state;
    expect(synced.compacting).toBe(false);
    expect(synced.tryLaterAttempts).toBe(0);
    expect(collabAllowsEditing(synced)).toBe(true);
    expect(collabAwaitsRetry(synced)).toBe(false);
  });

  it("a sync with nothing to clear keeps the same state object (no re-render per sync)", () => {
    const prev = { ...initialCollabAccess, unresolvedAttempts: 2 };
    expect(nextCollabAccess(prev, { kind: "synced" }).state).toBe(prev);
  });

  it("a refusal after a compaction ends the banner (the refusal notice replaces it)", () => {
    const compacting = nextCollabAccess(initialCollabAccess, close(COLLAB_PAGE_COMPACTING_REASON)).state;
    const refused = nextCollabAccess(compacting, close(`${COLLAB_UPDATE_REFUSED_PREFIX}page-full`)).state;
    expect(refused.compacting).toBe(false);
    expect(refused.refusalKind).toBe("page-full");
    const stale = nextCollabAccess(compacting, close(`${COLLAB_EPOCH_STALE_PREFIX}1`)).state;
    expect(stale.compacting).toBe(false);
    expect(stale.epochChangedTo).toBe(1);
  });

  it.each([
    ["an auth refusal", denied(COLLAB_LOAD_TRY_LATER_REASON)],
    ["a document CLOSE", close(COLLAB_LOAD_TRY_LATER_REASON)],
  ] as [string, CollabAccessEvent][])(
    "a load refused for CPU debt in %s is an ordinary try later: editable, 5 s, no refetch",
    (_, event) => {
      const step = nextCollabAccess(initialCollabAccess, event);
      expect(step.state.tryLaterAttempts).toBe(1);
      expect(step.state.compacting).toBe(false);
      expect(collabAllowsEditing(step.state)).toBe(true);
      expect(step.retryAfterMs).toBe(COLLAB_TRY_LATER_BASE_MS);
      expect(step.refreshToken || step.detach).toBe(false);
    },
  );

  // Anti-vacuity: the reasons next door keep their paths.
  it("a lookalike of the compacting reason is not compacting", () => {
    expect(classifyCollabCloseReason(`${COLLAB_PAGE_COMPACTING_REASON}x`, 1000)).toBe("other");
    const step = nextCollabAccess(initialCollabAccess, denied(`${COLLAB_PAGE_COMPACTING_REASON}x`));
    expect(step.state.compacting).toBe(false);
    expect(step.refreshToken).toBe(true);
  });
});

// cccvu/wiki-v2#847 — this browser's own Yjs copy broke (collab-copy-health.ts): refused like a server refusal.
describe("a broken local copy (local-copy-broken, #847)", () => {
  const broken: CollabAccessEvent = { kind: "local-copy-broken" };

  it("is refused: detach, close the socket, stop editing, the client's own rule, never reconnect, refetch or retry", () => {
    const step = nextCollabAccess(initialCollabAccess, broken);
    expect(step.state.refused).toBe(true);
    expect(step.state.refusalKind).toBe("generic");
    expect(step.state.refusedRule).toBe(COLLAB_LOCAL_COPY_RULE);
    expect(collabRefusalCause(step.state.refusedRule)).toBe("copy");
    expect(collabAllowsEditing(step.state)).toBe(false);
    expect(step.detach).toBe(true);
    expect(step.disconnectSocket).toBe(true);
    expect(step.reconnect || step.refreshToken || step.markDisconnected).toBe(false);
    expect(step.retryAfterMs).toBe(0);
    expect(collabAwaitsRetry(step.state)).toBe(false);
  });

  it("ends a compaction banner and a lost or try-later wait (the notice replaces them)", () => {
    const compacting = nextCollabAccess(initialCollabAccess, {
      kind: "server-close",
      socketConnected: true,
      reason: COLLAB_PAGE_COMPACTING_REASON,
    }).state;
    const step = nextCollabAccess(compacting, broken);
    expect(step.state.compacting).toBe(false);
    expect(collabAwaitsRetry(step.state)).toBe(false);
  });

  it("an editor already refused keeps its refusal (same state, nothing done)", () => {
    const refused = nextCollabAccess(initialCollabAccess, {
      kind: "server-close",
      socketConnected: true,
      reason: `${COLLAB_UPDATE_REFUSED_PREFIX}schema`,
    }).state;
    const step = nextCollabAccess(refused, broken);
    expect(step.state).toBe(refused);
    expect(step.state.refusedRule).toBe("schema");
    expect(step.detach || step.disconnectSocket).toBe(false);
  });
});
