// cccvu/wiki-v2#810 — the collab access controller driven through the REAL @hocuspocus/provider 4.7.1
// (HocuspocusProvider + HocuspocusProviderWebsocket, the options page-editor.tsx uses) over a scripted WebSocket,
// under fake timers. The pure rules are in collab-access.test.ts; this file pins what reaches the wire and when.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
} from "y-protocols/awareness";
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
} from "@hocuspocus/provider";
import {
  COLLAB_COMPACTING_BASE_MS,
  COLLAB_LOST_RETRY_MS,
  COLLAB_TRY_LATER_BASE_MS,
  COLLAB_UNRESOLVED_RETRY_MS,
  collabAllowsEditing,
  collabRetryDelay,
} from "./collab-access";
import { collabRefusalCause } from "./collab-refusal-cause";
import { COLLAB_UNSYNCED_KEY, CollabLocalCopy } from "./collab-epoch";
import { COLLAB_LOCAL_COPY_RULE } from "./collab-refusal-cause";
import { isWedged, wedgeWithKeyedSplit } from "./collab-copy-health.testkit";
import { createCollabAccessController } from "./collab-access-controller";
import { reopensOnVisible } from "./collab-reconnect";
import {
  applyClientSync,
  installedProviderVersion,
  ScriptedSocket,
  sentToken,
  serverFrames,
} from "./collab-scripted-socket.testkit";

const DOC = "page.p1";
/** An unsigned JWT that expires far in the future (jwt-decode only decodes). */
const jwt = (exp: number) =>
  `e30.${btoa(JSON.stringify({ exp })).replace(/=+$/, "")}.sig`;
const TOKEN = jwt(4_000_000_000);
const FRESH = jwt(4_000_000_001); // what a refetch returns (readable: an unreadable token counts as expired)

type RefetchResult = { isSuccess: boolean; data?: { token?: string } };

const live: {
  socket: HocuspocusProviderWebsocket;
  remote: HocuspocusProvider;
}[] = [];

function setup(
  options: {
    refetch?: () => Promise<RefetchResult>;
    random?: () => number;
    network?: EventTarget;
    epoch?: number;
    local?: (ydoc: Y.Doc) => CollabLocalCopy;
    /** wiki-v2 #867: the copy owner, the mount token, and what a token for another user does. */
    ownerId?: string;
    initialToken?: string;
    onOwnerMismatch?: () => void;
  } = {},
) {
  const socket = new HocuspocusProviderWebsocket({
    url: "ws://collab.test/collab",
    WebSocketPolyfill: ScriptedSocket,
  });
  const ydoc = new Y.Doc();
  const local = options.local?.(ydoc);
  const markDisconnected = vi.fn();
  const refetchToken = vi.fn(
    options.refetch ??
      (async (): Promise<RefetchResult> => ({
        isSuccess: true,
        data: { token: FRESH },
      })),
  );
  const initialToken = options.initialToken ?? TOKEN;
  const access = createCollabAccessController({
    socket,
    initialToken,
    refetchToken,
    ownerId: options.ownerId,
    onOwnerMismatch: options.onOwnerMismatch,
    onState: () => {},
    markDisconnected,
    random: options.random ?? (() => 1),
    network: options.network ?? null,
    epoch: options.epoch,
    local,
  });
  const remote = new HocuspocusProvider({
    websocketProvider: socket,
    name: DOC,
    document: ydoc,
    token: initialToken,
  });
  access.bind(remote);
  remote.attach();
  live.push({ socket, remote });
  return { socket, remote, ydoc, local, access, markDisconnected, refetchToken };
}

const sockets = () => ScriptedSocket.instances;
const last = () => sockets()[sockets().length - 1];
const flush = () => vi.advanceTimersByTimeAsync(0);
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** Open the newest socket and let the client send its Auth and SyncStep1. */
async function openLatest() {
  last().open();
  await flush();
  return last();
}

beforeEach(() => {
  vi.useFakeTimers();
  ScriptedSocket.reset();
});

afterEach(() => {
  for (const { socket, remote } of live.splice(0)) {
    remote.destroy();
    socket.destroy();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the provider under test", () => {
  it("is @hocuspocus/provider 4.7.1 (a stale install must not pass these tests)", () => {
    expect(installedProviderVersion()).toBe("4.7.1");
  });

  it("is built by page-editor.tsx with only a url, so these tests run the production defaults", () => {
    const source = readFileSync(
      join(__dirname, "..", "editor", "page-editor.tsx"),
      "utf8",
    );
    // #827: the url carries the copy's epoch (collab-epoch.ts) and #999's table capability flag, nothing else
    expect(source).toMatch(
      /new HocuspocusProviderWebsocket\(\{\s*url: withCollabTables\(withCollabEpoch\(collaborationURL, collabEpoch\.epoch\)\), \/\/ CCC \(#827, #999\)\s*\}\)/,
    );
  });

  // Why the visibility effect must not call connect() while the provider retries: connect() dials at once.
  it("dials at once on an explicit connect() during its backoff (the semantics the visibility gate protects)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9999);
    ScriptedSocket.onConstruct = (s) =>
      setTimeout(() => s.failBeforeOpen(), 10);
    const { socket } = setup();
    await advance(10); // the first upgrade is refused; the next try waits the backoff
    expect(sockets()).toHaveLength(1);
    void socket.connect();
    expect(sockets()).toHaveLength(2); // no wait at all
  });
});

describe("reconnect pace (#810, final live check L2-2)", () => {
  // An unstable resetIdle in its deps runs page-editor's visibility effect on EVERY status render, calling connect()
  // while the tab is visible and the status reads disconnected, so a refused upgrade would be retried at the round
  // trip's pace. Here the effect's decision runs on every status event (the worst case).
  function stormingVisibilityEffect(socket: HocuspocusProviderWebsocket) {
    socket.on("status", ({ status }: { status: WebSocketStatus }) => {
      if (reopensOnVisible("visible", status, socket)) void socket.connect();
    });
  }

  it("a refused upgrade is retried only on the provider's backoff, 1, 2, 4, 8 s apart (4 attempts in 15 s; the per-render reconnect made ~300 here, 42 live)", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9999); // the longest jittered waits
    ScriptedSocket.onConstruct = (s) =>
      setTimeout(() => s.failBeforeOpen(), 50);
    const { socket } = setup();
    stormingVisibilityEffect(socket);
    const at: number[] = [];
    let seen = 0;
    for (let t = 0; t <= 15_050; t += 50) {
      while (seen < sockets().length) {
        at.push(t);
        seen += 1;
      }
      await advance(50);
    }
    expect(at).toEqual(
      [0, 1_050, 3_100, 7_150, 15_200].filter((t) => t <= 15_050),
    );
    expect(sockets().length).toBeLessThanOrEqual(5);
  });

  it("whatever the jitter, two attempts are never less than 1 s apart", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0); // the shortest jittered waits
    ScriptedSocket.onConstruct = (s) =>
      setTimeout(() => s.failBeforeOpen(), 50);
    const { socket } = setup();
    stormingVisibilityEffect(socket);
    await advance(15_000);
    expect(sockets().length).toBeLessThanOrEqual(15);
    expect(sockets().length).toBeGreaterThanOrEqual(10); // and it does keep trying
  });
});

describe("an editor cut off before authentication (#810, review R5-N4)", () => {
  it("reconnects on the provider's backoff, re-authenticates, syncs the server's content and sends its own edit", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9999);
    const { remote, ydoc, access } = setup();
    const first = await openLatest();
    expect(sentToken(first)).toBe(TOKEN);
    // the server's pre-auth deadline (or byte bound) cuts it with no message
    first.serverClose(1006);
    await flush();
    ydoc.getText("t").insert(0, "offline edit "); // typed during the outage
    await advance(999);
    expect(sockets()).toHaveLength(1);
    await advance(1);
    expect(sockets()).toHaveLength(2);

    const serverDoc = new Y.Doc();
    serverDoc.getText("t").insert(0, "server content");
    const second = await openLatest();
    expect(sentToken(second)).toBe(TOKEN);
    const synced = vi.fn();
    remote.on("synced", synced);
    second.receive(serverFrames.authenticated(DOC));
    second.receive(serverFrames.syncStep1(DOC, serverDoc));
    second.receive(serverFrames.syncStep2(DOC, serverDoc));
    await flush();

    expect(synced).toHaveBeenCalled();
    expect(ydoc.getText("t").toString()).toContain("server content");
    applyClientSync(second, serverDoc);
    expect(serverDoc.getText("t").toString()).toContain("offline edit");
    expect(collabAllowsEditing(access.state)).toBe(true);
    expect(access.state.tryLaterAttempts).toBe(0);
  });
});

describe("try later (#810, F2, T2)", () => {
  it.each([
    [1, 5_000],
    [0, 2_500],
  ])(
    "an auth-rate refusal + 4401 builds no socket before the jittered wait (random %s ⇒ %s ms), and never refetches or goes lost",
    async (r, wait) => {
      expect(collabRetryDelay(COLLAB_TRY_LATER_BASE_MS, () => r)).toBe(wait);
      const { access, markDisconnected, refetchToken } = setup({
        random: () => r,
      });
      const first = await openLatest();
      first.receive(
        serverFrames.permissionDenied(DOC, "ccc:collab-auth-rate-limited"),
      );
      first.serverClose(4401); // bounded-socket.ts closes a refused socket
      await flush();
      expect(markDisconnected).toHaveBeenCalledTimes(1);
      expect(refetchToken).not.toHaveBeenCalled();
      expect(access.state.lost).toBe(false);
      expect(collabAllowsEditing(access.state)).toBe(true); // edits wait in the Y doc, as offline
      await advance(wait - 1);
      expect(sockets()).toHaveLength(1); // the provider's own 1 s reconnect never ran
      await advance(1);
      expect(sockets()).toHaveLength(2);
      // the retry is judged like any open. #827: an authentication alone keeps the wait (a load can still trip);
      // the server's Step2 (the provider's `synced`) resets it
      const second = await openLatest();
      second.receive(serverFrames.authenticated(DOC));
      await flush();
      expect(access.state.tryLaterAttempts).toBe(1);
      second.receive(serverFrames.syncStep2(DOC, new Y.Doc()));
      await flush();
      expect(access.state.tryLaterAttempts).toBe(0);
      expect(sockets()).toHaveLength(2);
    },
  );

  it("refusals in a row wait 5, 10, 20 s (random 1): one socket per wait, never the provider's 1 s", async () => {
    const { refetchToken } = setup({ random: () => 1 });
    const opened: number[] = [];
    let now = 0;
    for (const wait of [5_000, 10_000, 20_000]) {
      const s = await openLatest();
      opened.push(now);
      s.receive(
        serverFrames.permissionDenied(DOC, "ccc:collab-user-connections"),
      );
      s.serverClose(4401);
      await flush();
      const before = sockets().length;
      await advance(wait - 1);
      expect(sockets()).toHaveLength(before);
      await advance(1);
      expect(sockets()).toHaveLength(before + 1);
      now += wait;
    }
    expect(opened).toEqual([0, 5_000, 15_000]);
    expect(refetchToken).not.toHaveBeenCalled();
  });

  it.each([
    [4429, "ccc:collab-user-connections"],
    [1013, "ccc:collab-try-later"],
    [1013, "Try Again Later"],
  ])(
    "a socket close %s (%s) after authentication waits too, and stays editable",
    async (code, reason) => {
      const { access, markDisconnected } = setup({ random: () => 1 });
      const first = await openLatest();
      first.receive(serverFrames.authenticated(DOC));
      await flush();
      first.serverClose(code, reason);
      await flush();
      expect(markDisconnected).toHaveBeenCalledTimes(1);
      expect(collabAllowsEditing(access.state)).toBe(true);
      await advance(COLLAB_TRY_LATER_BASE_MS - 1);
      expect(sockets()).toHaveLength(1);
      await advance(1);
      expect(sockets()).toHaveLength(2);
    },
  );

  // Anti-vacuity for the waits above: an ordinary close after a message is the provider's fixed 1 s reconnect.
  it("an ordinary close after a message is reconnected by the provider in 1 s (what try-later replaces)", async () => {
    setup();
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    await flush();
    first.serverClose(1001, "going away");
    await advance(999);
    expect(sockets()).toHaveLength(1);
    await advance(1);
    expect(sockets()).toHaveLength(2);
  });

  it("the timer never redials a socket something else already reopened (the tab became visible)", async () => {
    const { socket } = setup({ random: () => 1 });
    const first = await openLatest();
    first.receive(
      serverFrames.permissionDenied(DOC, "ccc:collab-auth-rate-limited"),
    );
    first.serverClose(4401);
    await flush();
    expect(
      reopensOnVisible("visible", WebSocketStatus.Disconnected, socket),
    ).toBe(true);
    void socket.connect(); // the visibility effect
    expect(sockets()).toHaveLength(2);
    await advance(COLLAB_TRY_LATER_BASE_MS);
    expect(sockets()).toHaveLength(2); // the timer saw shouldConnect and stood down
  });
});

describe("the network coming back skips the provider's backoff (#810 review: no 30 s wait after a drop)", () => {
  const online = (network: EventTarget) =>
    network.dispatchEvent(new Event("online"));

  it("a socket the provider is retrying is dialled once at once on `online`, not after its grown backoff", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9999);
    ScriptedSocket.onConstruct = (s) =>
      setTimeout(() => s.failBeforeOpen(), 10);
    const network = new EventTarget();
    setup({ network });
    await advance(20_000); // offline: every try fails, the backoff grows toward 30 s
    const before = sockets().length;
    await advance(1_000);
    expect(sockets()).toHaveLength(before); // waiting out a long backoff
    online(network);
    expect(sockets()).toHaveLength(before + 1); // dialled at once
    online(network);
    expect(sockets()).toHaveLength(before + 1); // a dial in flight (connecting) is left alone
  });

  it("never dials a socket the controller closed (try later keeps its pacing) or a connected one", async () => {
    const network = new EventTarget();
    setup({ network, random: () => 1 });
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    await flush();
    online(network);
    expect(sockets()).toHaveLength(1); // connected: nothing to do
    first.receive(
      serverFrames.permissionDenied(DOC, "ccc:collab-auth-rate-limited"),
    );
    first.serverClose(4401);
    await flush();
    online(network);
    expect(sockets()).toHaveLength(1); // shouldConnect false: the try-later timer owns the redial
    await advance(COLLAB_TRY_LATER_BASE_MS);
    expect(sockets()).toHaveLength(2);
  });

  it("a destroyed controller dials nothing on `online`", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9999);
    ScriptedSocket.onConstruct = (s) =>
      setTimeout(() => s.failBeforeOpen(), 10);
    const network = new EventTarget();
    const { access } = setup({ network });
    await advance(5_000);
    access.destroy();
    const before = sockets().length;
    online(network);
    expect(sockets()).toHaveLength(before);
  });
});

describe("token refetch closes the socket first (#810, review R4-F3)", () => {
  it("a refusal + 4401 opens no socket while the refetch is in flight, then exactly one, with the NEW token", async () => {
    let resolveRefetch!: (r: RefetchResult) => void;
    const { access, markDisconnected, refetchToken } = setup({
      refetch: () => new Promise((resolve) => (resolveRefetch = resolve)),
    });
    const first = await openLatest();
    first.receive(serverFrames.permissionDenied(DOC, "permission-denied"));
    first.serverClose(4401);
    await advance(5_000); // a slow refetch: the provider's 1 s reconnect would have re-sent the OLD token
    expect(refetchToken).toHaveBeenCalledTimes(1);
    expect(sockets()).toHaveLength(1);
    expect(access.state.lost).toBe(false);
    resolveRefetch({ isSuccess: true, data: { token: FRESH } });
    await flush();
    expect(sockets()).toHaveLength(2);
    const second = await openLatest();
    expect(sentToken(second)).toBe(FRESH);
    second.receive(serverFrames.authenticated(DOC));
    await flush();
    expect(access.state.lost).toBe(false);
    expect(markDisconnected).not.toHaveBeenCalled(); // "connection lost" never flashed
    expect(sockets()).toHaveLength(2);
  });
});

describe("a collab token for another user is never used (wiki-v2 #867, PR 972 review SEC2)", () => {
  /** An unsigned JWT for `sub` that expires far in the future. */
  const tokenFor = (sub: string, exp = 4_000_000_000) =>
    `e30.${btoa(JSON.stringify({ sub, exp })).replace(/=+$/, "")}.sig`;

  it("a re-mint answering for another user (B signed in on this browser) sets nothing, reopens nothing, and reloads", async () => {
    const onOwnerMismatch = vi.fn();
    const { refetchToken, remote, access } = setup({
      ownerId: "user-a",
      initialToken: tokenFor("user-a"),
      refetch: async () => ({ isSuccess: true, data: { token: tokenFor("user-b", 4_000_000_001) } }),
      onOwnerMismatch,
    });
    const first = await openLatest();
    first.receive(serverFrames.permissionDenied(DOC, "permission-denied"));
    first.serverClose(4401);
    await flush();
    expect(refetchToken).toHaveBeenCalledTimes(1);
    await advance(60_000);
    expect(onOwnerMismatch).toHaveBeenCalledTimes(1);
    expect(sockets()).toHaveLength(1); // never reopened with B's token
    expect(remote.configuration.token).toBe(tokenFor("user-a"));
    expect(access.state.refused).toBe(true);
  });

  it("a mount token for another user is never sent: bind refuses (not editable, never re-attached) and reloads", async () => {
    const onOwnerMismatch = vi.fn();
    const { access } = setup({ ownerId: "user-a", initialToken: tokenFor("user-b"), onOwnerMismatch });
    await flush();
    expect(onOwnerMismatch).toHaveBeenCalledTimes(1);
    expect(access.state.refused).toBe(true); // page-editor.tsx attaches only an unrefused provider
    expect(collabAllowsEditing(access.state)).toBe(false);
  });

  it("control: the owner's own re-mint, and an unreadable token (left to the server), are used as before", async () => {
    const onOwnerMismatch = vi.fn();
    setup({
      ownerId: "user-a",
      initialToken: tokenFor("user-a"),
      refetch: async () => ({ isSuccess: true, data: { token: tokenFor("user-a", 4_000_000_001) } }),
      onOwnerMismatch,
    });
    const first = await openLatest();
    first.receive(serverFrames.permissionDenied(DOC, "permission-denied"));
    first.serverClose(4401);
    await flush();
    const second = await openLatest();
    expect(sentToken(second)).toBe(tokenFor("user-a", 4_000_000_001));
    expect(onOwnerMismatch).not.toHaveBeenCalled();
  });
});

describe("lost (#790, #810)", () => {
  it("a refusal after the refetch is lost: no socket until the jittered COLLAB_LOST_RETRY_MS", async () => {
    const { access, markDisconnected } = setup({ random: () => 0 });
    const first = await openLatest();
    first.receive(serverFrames.permissionDenied(DOC, "permission-denied"));
    first.serverClose(4401);
    await flush(); // the refetch succeeds and reopens with the new token
    expect(sockets()).toHaveLength(2);
    const second = await openLatest();
    second.receive(serverFrames.permissionDenied(DOC, "permission-denied"));
    second.serverClose(4401);
    await flush();
    expect(access.state.lost).toBe(true);
    expect(markDisconnected).toHaveBeenCalledTimes(1);
    const wait = collabRetryDelay(COLLAB_LOST_RETRY_MS, () => 0);
    expect(wait).toBe(30_000);
    await advance(wait - 1);
    expect(sockets()).toHaveLength(2);
    await advance(1);
    expect(sockets()).toHaveLength(3);
  });
});

// cccvu/wiki-v2#842 — an `unresolved` close is retried a bounded number of times: at once, then through the same jittered
// retry timer as a try later, never at the provider's fixed 1 s. Only a full sync acknowledgement resets the budget.
describe("unresolved (#842: bounded retries)", () => {
  const UNRESOLVED = "ccc:collab-update-unresolved";

  /** The server could not decide this socket's frame: a document CLOSE with the unresolved reason. */
  async function unresolvedOn(s: ScriptedSocket) {
    s.receive(serverFrames.close(DOC, UNRESOLVED));
    await flush();
  }

  /** Open the newest socket and authenticate it (the replay is judged after the authentication). */
  async function openAuthenticated() {
    const s = await openLatest();
    s.receive(serverFrames.authenticated(DOC));
    await flush();
    return s;
  }

  it("retries at once, then after 0.5, 1, 2 s, one socket per wait; the replay landing resets the budget", async () => {
    const { access, ydoc, markDisconnected, refetchToken } = setup({
      random: () => 1, // the longest jittered waits
    });
    ydoc.getText("t").insert(0, "lost in the crash "); // the copy this editor replays
    let s = await openAuthenticated();
    await unresolvedOn(s);
    expect(s.closedByClient).toBe(true);
    expect(sockets()).toHaveLength(2); // the first retry: at once, as before #842
    for (const wait of [500, 1_000, 2_000]) {
      s = await openAuthenticated();
      await unresolvedOn(s);
      expect(s.closedByClient).toBe(true); // the controller closed it: its timer owns the redial
      expect(collabAllowsEditing(access.state)).toBe(true);
      const before = sockets().length;
      await advance(wait - 1);
      expect(sockets()).toHaveLength(before); // neither early nor the provider's own 1 s reconnect
      await advance(1);
      expect(sockets()).toHaveLength(before + 1);
    }
    expect(access.state.unresolvedAttempts).toBe(4);

    // the owner's frame has reached the server: this open's replay lands, and every frame it sent is acknowledged
    const serverDoc = new Y.Doc();
    s = await openAuthenticated();
    s.receive(serverFrames.syncStep1(DOC, serverDoc));
    await flush();
    applyClientSync(s, serverDoc);
    expect(serverDoc.getText("t").toString()).toContain("lost in the crash");
    s.receive(serverFrames.syncStatus(DOC));
    await flush();
    expect(access.state.unresolvedAttempts).toBe(0);
    expect(access.state.refused).toBe(false);

    // a fresh budget: the next unresolved reconnects at once again
    const before = sockets().length;
    await unresolvedOn(s);
    expect(sockets()).toHaveLength(before + 1);
    expect(access.state.unresolvedAttempts).toBe(1);
    expect(markDisconnected).not.toHaveBeenCalled();
    expect(refetchToken).not.toHaveBeenCalled();
  });

  it("an authentication alone never resets the budget: the 7th unresolved is refused for good (cause copy)", async () => {
    const { access, markDisconnected, refetchToken } = setup({
      random: () => 0, // the shortest jittered waits: half of each
    });
    const opened: number[] = [];
    let now = 0;
    let s = await openAuthenticated();
    for (const wait of [0, 250, 500, 1_000, 2_000, 4_000]) {
      await unresolvedOn(s);
      expect(access.state.refused).toBe(false);
      await advance(wait);
      now += wait;
      opened.push(now);
      expect(sockets()).toHaveLength(opened.length + 1);
      s = await openAuthenticated();
    }
    expect(opened).toEqual([0, 250, 750, 1_750, 3_750, 7_750]);
    expect(access.state.unresolvedAttempts).toBe(6);

    await unresolvedOn(s);
    expect(access.state.refused).toBe(true);
    expect(access.state.refusedRule).toBe("unresolved");
    expect(access.state.refusalKind).toBe("generic");
    expect(collabRefusalCause(access.state.refusedRule)).toBe("copy");
    expect(collabAllowsEditing(access.state)).toBe(false);
    expect(s.closedByClient).toBe(true);
    await advance(COLLAB_LOST_RETRY_MS);
    expect(sockets()).toHaveLength(7); // final: nothing reopens it
    expect(markDisconnected).not.toHaveBeenCalled(); // the notice speaks; the header never says "Retrying..."
    expect(refetchToken).not.toHaveBeenCalled();
  });

  it("the timer never redials a socket something else already reopened (the tab became visible)", async () => {
    const { socket } = setup({ random: () => 1 });
    let s = await openAuthenticated();
    await unresolvedOn(s); // at once
    s = await openAuthenticated();
    await unresolvedOn(s); // waits 0.5 s
    expect(reopensOnVisible("visible", WebSocketStatus.Disconnected, socket)).toBe(true);
    void socket.connect(); // the visibility effect
    expect(sockets()).toHaveLength(3);
    await advance(COLLAB_UNRESOLVED_RETRY_MS[1]);
    expect(sockets()).toHaveLength(3); // the timer saw shouldConnect and stood down
  });
});

describe("destroy", () => {
  it("stops the retry timer, and a late refetch result changes nothing", async () => {
    let resolveRefetch!: (r: RefetchResult) => void;
    const first = setup({ random: () => 1 });
    const s1 = await openLatest();
    s1.receive(
      serverFrames.permissionDenied(DOC, "ccc:collab-auth-rate-limited"),
    );
    s1.serverClose(4401);
    await flush();
    first.access.destroy();
    await advance(COLLAB_LOST_RETRY_MS);
    expect(sockets()).toHaveLength(1);

    ScriptedSocket.reset();
    const second = setup({
      refetch: () => new Promise((resolve) => (resolveRefetch = resolve)),
    });
    const s2 = await openLatest();
    s2.receive(serverFrames.permissionDenied(DOC, "permission-denied"));
    s2.serverClose(4401);
    await flush();
    second.access.destroy();
    resolveRefetch({ isSuccess: true, data: { token: FRESH } });
    await advance(5_000);
    expect(sockets()).toHaveLength(1);
  });
});

describe("reopensOnVisible (#810, EXT-4)", () => {
  it("reopens only a visible, disconnected socket that nothing is retrying", () => {
    const retrying = { shouldConnect: true };
    const closed = { shouldConnect: false };
    let calls = 0;
    for (let i = 0; i < 20; i += 1) {
      if (reopensOnVisible("visible", WebSocketStatus.Disconnected, retrying))
        calls += 1;
    }
    expect(calls).toBe(0);
    expect(
      reopensOnVisible("visible", WebSocketStatus.Disconnected, closed),
    ).toBe(true);
    expect(
      reopensOnVisible("hidden", WebSocketStatus.Disconnected, closed),
    ).toBe(false);
    expect(
      reopensOnVisible("visible", WebSocketStatus.Connecting, closed),
    ).toBe(false);
    expect(reopensOnVisible("visible", WebSocketStatus.Connected, closed)).toBe(
      false,
    );
  });
});

// cccvu/wiki-v2#827 — the page-level answers through the real provider: an epoch-stale refusal stops this copy for
// good and names the new epoch, a compaction is waited out read-only, and the dirty marker sees the provider's origin.
describe("#827 through the real provider", () => {
  it("an epoch-stale load refusal detaches and closes for good, naming the new epoch (no refetch, no retry)", async () => {
    const { access, refetchToken, markDisconnected, ydoc } = setup({ epoch: 1 });
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    first.receive(
      serverFrames.permissionDenied(DOC, "ccc:collab-update-refused:epoch-stale:2"),
    );
    await flush();
    expect(access.state.epochChangedTo).toBe(2);
    expect(access.state.refusalKind).toBe("compacted");
    expect(collabAllowsEditing(access.state)).toBe(false);
    expect(refetchToken).not.toHaveBeenCalled();
    expect(markDisconnected).not.toHaveBeenCalled();
    await advance(COLLAB_LOST_RETRY_MS * 2);
    expect(sockets()).toHaveLength(1); // nothing reconnects this lineage
    const sentBefore = first.sent.length;
    ydoc.getText("t").insert(0, "after"); // detached: an edit is not sent
    expect(first.sent.length).toBe(sentBefore);
  });

  it("an epoch-stale refusal naming this copy's own epoch is an ordinary refusal (no switch, no loop)", async () => {
    const { access } = setup({ epoch: 2 });
    const first = await openLatest();
    first.receive(
      serverFrames.permissionDenied(DOC, "ccc:collab-update-refused:epoch-stale:2"),
    );
    await flush();
    expect(access.state.refused).toBe(true);
    expect(access.state.refusalKind).toBe("generic");
    expect(access.state.epochChangedTo).toBeNull();
  });

  it("a compaction close is waited out read-only from 2 s; the next sync ends it", async () => {
    const { access, markDisconnected, refetchToken } = setup({ random: () => 1 });
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    await flush();
    first.serverClose(1013, "ccc:collab-page-compacting");
    await flush();
    expect(access.state.compacting).toBe(true);
    expect(collabAllowsEditing(access.state)).toBe(false);
    expect(markDisconnected).toHaveBeenCalledTimes(1);
    await advance(COLLAB_COMPACTING_BASE_MS - 1);
    expect(sockets()).toHaveLength(1);
    await advance(1);
    expect(sockets()).toHaveLength(2);
    const second = await openLatest();
    second.receive(serverFrames.authenticated(DOC));
    await flush();
    expect(access.state.compacting).toBe(true); // authenticated is not loaded
    second.receive(serverFrames.syncStep2(DOC, new Y.Doc()));
    await flush();
    expect(access.state.compacting).toBe(false);
    expect(collabAllowsEditing(access.state)).toBe(true);
    expect(refetchToken).not.toHaveBeenCalled();
  });

  it("a load refused while compacting waits again, longer each time (an authentication does not reset it)", async () => {
    const { access } = setup({ random: () => 1 });
    for (const wait of [2_000, 4_000, 8_000]) {
      const s = await openLatest();
      s.receive(serverFrames.authenticated(DOC));
      s.receive(serverFrames.permissionDenied(DOC, "ccc:collab-page-compacting"));
      s.serverClose(4401);
      await flush();
      expect(access.state.compacting).toBe(true);
      const before = sockets().length;
      await advance(wait - 1);
      expect(sockets()).toHaveLength(before);
      await advance(1);
      expect(sockets()).toHaveLength(before + 1);
    }
  });

  function memoryLocal(ydoc: Y.Doc) {
    const store = new Map<string, unknown>();
    return {
      doc: ydoc,
      store,
      get: async (key: string) => store.get(key),
      set: async (key: string, value: number) => store.set(key, value),
    };
  }

  it("the copy is dirty from a local edit until the server acknowledged it; the server's own updates never dirty it", async () => {
    const { access, ydoc, local } = setup({ local: memoryLocal });
    expect(await access.isCopyDirty()).toBe(false);
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    const serverDoc = new Y.Doc();
    serverDoc.getText("t").insert(0, "server content");
    first.receive(serverFrames.syncStep2(DOC, serverDoc)); // applied with the provider as origin
    await flush();
    expect(ydoc.getText("t").toString()).toBe("server content");
    expect(await access.isCopyDirty()).toBe(false);
    ydoc.getText("t").insert(0, "typed ");
    expect(await access.isCopyDirty()).toBe(true);
    expect((local as ReturnType<typeof memoryLocal>).store.get(COLLAB_UNSYNCED_KEY)).toBe(1);
    // the provider counts its Step1 (reset to 1) and the update: two acknowledgements bring it to 0
    first.receive(serverFrames.syncStatus(DOC));
    first.receive(serverFrames.syncStatus(DOC));
    await flush();
    expect(await access.isCopyDirty()).toBe(false);
    expect((local as ReturnType<typeof memoryLocal>).store.get(COLLAB_UNSYNCED_KEY)).toBe(0);
  });

  it("a refused frame (a nack) leaves the copy dirty", async () => {
    const { access, ydoc } = setup({ local: memoryLocal });
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    await flush();
    ydoc.getText("t").insert(0, "typed");
    first.receive(serverFrames.syncStatus(DOC, false));
    first.receive(serverFrames.syncStatus(DOC, false));
    await flush();
    expect(await access.isCopyDirty()).toBe(true);
  });

  it("without a local copy, the copy reads dirty (never switch away from what cannot be checked)", async () => {
    const { access } = setup();
    expect(await access.isCopyDirty()).toBe(true);
  });
});

// The ledger-echo case (#781): the notice's copy follows the rule, so the rule must survive the real
// provider's CLOSE handling (MessageReceiver → forwardClose, code 1000) and a raw socket close with a reason.
describe("the refused rule reaches the controller (refusedRule)", () => {
  it.each(["root", "schema"])(
    "a document CLOSE refused on %s records that rule, detaches, closes the socket and never reconnects",
    async (rule) => {
      const { access, markDisconnected } = setup();
      const socket = await openLatest();
      socket.receive(serverFrames.authenticated(DOC));
      await flush();
      socket.receive(
        serverFrames.close(DOC, `ccc:collab-update-refused:${rule}`),
      );
      await flush();
      expect(access.state.refused).toBe(true);
      expect(access.state.refusedRule).toBe(rule);
      expect(access.state.refusalKind).toBe("generic");
      expect(socket.closedByClient).toBe(true);
      expect(markDisconnected).not.toHaveBeenCalled();
      await advance(60_000);
      expect(sockets()).toHaveLength(1);
    },
  );

  it("a raw 4422 close with the refused reason records the rule; a raw 1009 records none and is too big", async () => {
    const first = setup();
    const a = await openLatest();
    a.receive(serverFrames.authenticated(DOC));
    await flush();
    a.serverClose(4422, "ccc:collab-update-refused:schema");
    await flush();
    expect(first.access.state.refused).toBe(true);
    expect(first.access.state.refusedRule).toBe("schema");
    expect(first.access.state.refusalKind).toBe("generic");

    const second = setup();
    const b = await openLatest();
    b.receive(serverFrames.authenticated(DOC));
    await flush();
    b.serverClose(1009);
    await flush();
    expect(second.access.state.refused).toBe(true);
    expect(second.access.state.refusedRule).toBeNull();
    expect(second.access.state.refusalKind).toBe("too-big");
  });
});

// cccvu/wiki-v2#847 — a broken local copy (collab-copy-health.ts) through the real provider: the controller refuses it
// like a server refusal, so the broken copy stops sending, and nothing it watched outlives destroy().
describe("a broken local copy (#847)", () => {
  /** A y-indexeddb stand-in: its doc, its custom store, and its `synced` flag. */
  function idbLocal(synced: boolean) {
    return (ydoc: Y.Doc) => {
      const store = new Map<string, unknown>();
      return {
        doc: ydoc,
        synced,
        get: async (key: string) => store.get(key),
        set: async (key: string, value: number) => store.set(key, value),
      };
    };
  }
  const MALFORMED = Uint8Array.from([5, 1, 7, 0, 9]);
  const TRANSACTION_EVENTS = [
    "beforeAllTransactions",
    "afterAllTransactions",
    "beforeTransaction",
  ];
  const listeners = (ydoc: Y.Doc) =>
    TRANSACTION_EVENTS.map(
      (e) =>
        (ydoc as unknown as { _observers: Map<string, Set<unknown>> })._observers
          .get(e)?.size ?? 0,
    );

  it("a wedged document (bug M2) is refused with the client's rule: detached, socket closed, never reconnected", async () => {
    const { access, remote, ydoc, markDisconnected, refetchToken } = setup({
      local: idbLocal(true),
    });
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    await flush();
    wedgeWithKeyedSplit(ydoc);
    expect(isWedged(ydoc)).toBe(true);
    expect(access.state.refused).toBe(false); // never synchronously, inside the throwing transaction
    await flush();
    expect(access.state.refused).toBe(true);
    expect(access.state.refusedRule).toBe(COLLAB_LOCAL_COPY_RULE);
    expect(access.state.refusalKind).toBe("generic");
    expect(collabAllowsEditing(access.state)).toBe(false);
    expect(remote.isAttached).toBe(false);
    expect(first.closedByClient).toBe(true);
    expect(markDisconnected).not.toHaveBeenCalled();
    expect(refetchToken).not.toHaveBeenCalled();
    const sentBefore = first.sent.length;
    ydoc.getText("t").insert(0, "after");
    await advance(COLLAB_LOST_RETRY_MS * 2);
    expect(first.sent.length).toBe(sentBefore);
    expect(sockets()).toHaveLength(1);
  });

  it("a stored copy whose replay threw is refused, and a later edit (the doc is not wedged) is never sent", async () => {
    const { access, ydoc, local } = setup({ local: idbLocal(false) });
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    await flush();
    expect(() =>
      Y.transact(ydoc, () => Y.applyUpdate(ydoc, MALFORMED), local, false),
    ).toThrow();
    await flush();
    expect(access.state.refused).toBe(true);
    expect(access.state.refusedRule).toBe(COLLAB_LOCAL_COPY_RULE);
    expect(first.closedByClient).toBe(true);
    const sentBefore = first.sent.length;
    ydoc.getText("t").insert(0, "after");
    await advance(1_000);
    expect(isWedged(ydoc)).toBe(false);
    expect(first.sent.length).toBe(sentBefore);
  });

  it("a healthy copy is not refused (control: the same edit is sent)", async () => {
    const { access, ydoc } = setup({ local: idbLocal(true) });
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    first.receive(serverFrames.syncStep2(DOC, new Y.Doc()));
    await flush();
    const sentBefore = first.sent.length;
    ydoc.getText("t").insert(0, "typed");
    await advance(1_000);
    expect(access.state.refused).toBe(false);
    expect(first.sent.length).toBeGreaterThan(sentBefore);
  });

  it("after destroy() its listeners are gone and a wedge changes nothing", async () => {
    const { access, ydoc } = setup({ local: idbLocal(true) });
    const bound = listeners(ydoc);
    access.destroy();
    expect(listeners(ydoc)).toEqual(bound.map((n) => n - 1));
    wedgeWithKeyedSplit(ydoc);
    await flush();
    expect(access.state.refused).toBe(false);
  });
});

// cccvu/wiki-v2 #845 — Yjs regenerates `doc.clientID` (in the remote transaction's cleanup) when a remote update writes at
// it; y-protocols' Awareness keeps the id it was built with. The controller follows the document's id: the old id's state
// is removed (a null at its next clock), the new id is announced at a clock every receiver applies (≥ 1), and nothing is
// sent when there is no local state.
describe("the awareness follows a regenerated client id (#845)", () => {
  const awarenesses: Awareness[] = [];
  afterEach(() => {
    for (const a of awarenesses.splice(0)) a.destroy();
  });

  /** A real Y.Doc and Awareness behind the controller's provider slice (the parts a fake provider leaves out). */
  function bound() {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    awarenesses.push(awareness);
    const provider = {
      configuration: {},
      detach: () => {},
      on: () => {},
      off: () => {},
      document: doc,
      awareness,
    };
    const access = createCollabAccessController({
      socket: { shouldConnect: true, status: WebSocketStatus.Connected, connect: async () => {}, disconnect: () => {}, on: () => {}, off: () => {} } as any,
      initialToken: TOKEN,
      refetchToken: async () => ({ isSuccess: true, data: { token: FRESH } }),
      onState: () => {},
      markDisconnected: () => {},
      network: null,
    });
    access.bind(provider);
    // What the provider sends: every awareness `update`, encoded when it is emitted (as awarenessUpdateHandler does).
    const sent: Uint8Array[] = [];
    awareness.on("update", ({ added, updated, removed }: Record<string, number[]>) => {
      sent.push(encodeAwarenessUpdate(awareness, added.concat(updated, removed)));
    });
    return { doc, awareness, access, sent };
  }

  /** A remote update that writes at the doc's own id (a copy of the doc plus one insert at its id): Yjs regenerates it. */
  function regenerate(doc: Y.Doc) {
    const before = doc.clientID;
    const twin = new Y.Doc();
    Y.applyUpdate(twin, Y.encodeStateAsUpdate(doc));
    twin.clientID = doc.clientID;
    twin.getText("server").insert(0, "x");
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(twin), "server");
    expect(doc.clientID).not.toBe(before); // anti-vacuity: Yjs did regenerate
    return before;
  }

  /** A peer that already holds `awareness`'s current local state at its current clock. */
  function peerOf(awareness: Awareness) {
    const peer = new Awareness(new Y.Doc());
    awarenesses.push(peer);
    applyAwarenessUpdate(peer, encodeAwarenessUpdate(awareness, [awareness.clientID]), "remote");
    return peer;
  }

  it("a receiver that applies every frame sent ends with the new id's state and without the old id (a clock-0 announce would be dropped)", () => {
    const { doc, awareness, sent } = bound();
    awareness.setLocalStateField("user", { name: "Ada" });
    const peer = peerOf(awareness);
    const state = awareness.getLocalState();
    const old = regenerate(doc);
    const now = doc.clientID;
    expect(awareness.clientID).toBe(now);
    expect(awareness.getLocalState()).toEqual(state);
    expect(awareness.getStates().has(old)).toBe(false);
    expect(awareness.meta.get(now)!.clock).toBeGreaterThanOrEqual(1);
    expect(peer.getStates().get(old)).toEqual(state); // before the frames: the peer still shows the old id
    for (const frame of sent) applyAwarenessUpdate(peer, frame, "remote");
    expect(peer.getStates().get(now)).toEqual(state);
    expect(peer.getStates().has(old)).toBe(false);
  });

  it("follows every regeneration, not only the first", () => {
    const { doc, awareness, sent } = bound();
    awareness.setLocalStateField("user", { name: "Ada" });
    const peer = peerOf(awareness);
    const seen = [doc.clientID];
    for (let i = 0; i < 3; i += 1) {
      regenerate(doc);
      seen.push(doc.clientID);
      expect(awareness.clientID).toBe(doc.clientID);
    }
    for (const frame of sent) applyAwarenessUpdate(peer, frame, "remote");
    expect(peer.getStates().get(doc.clientID)).toEqual({ user: { name: "Ada" } });
    for (const id of seen.slice(0, -1)) expect(peer.getStates().has(id)).toBe(false);
  });

  it("a new id that collides with a peer's (known at a higher clock) is announced above that clock, so receivers apply it", () => {
    const { doc, awareness, sent } = bound();
    awareness.setLocalStateField("user", { name: "Ada" });
    const peer = peerOf(awareness);
    // Another client already holds the id Yjs will move this doc to, at clock 49, known to this awareness and the peer.
    const taken = (awareness.clientID % 1_000_000) + 7;
    const other = new Awareness(new Y.Doc());
    awarenesses.push(other);
    other.clientID = taken;
    for (let i = 0; i < 50; i += 1) other.setLocalState({ n: i });
    const othersFrame = encodeAwarenessUpdate(other, [taken]);
    applyAwarenessUpdate(awareness, othersFrame, "remote");
    applyAwarenessUpdate(peer, othersFrame, "remote");
    expect(peer.meta.get(taken)!.clock).toBeGreaterThan(40); // precondition: far above this awareness's own clock
    doc.clientID = taken; // the regenerated id (Yjs picks it at random; fixed here)
    doc.transact(() => doc.getText("t").insert(0, "x"));
    expect(awareness.clientID).toBe(taken);
    for (const frame of sent) applyAwarenessUpdate(peer, frame, "remote");
    expect(peer.getStates().get(taken)).toEqual({ user: { name: "Ada" } });
  });

  it("with no local state (after a page hide), moves the id and its clock but sends nothing; the next state goes out at a clock receivers apply", () => {
    const { doc, awareness, sent } = bound();
    awareness.setLocalState(null);
    const peer = new Awareness(new Y.Doc());
    awarenesses.push(peer);
    sent.length = 0;
    regenerate(doc);
    expect(awareness.clientID).toBe(doc.clientID);
    expect(sent).toEqual([]);
    awareness.setLocalState({ user: { name: "Ada" } });
    for (const frame of sent) applyAwarenessUpdate(peer, frame, "remote");
    expect(peer.getStates().get(doc.clientID)).toEqual({ user: { name: "Ada" } });
  });

  it("an id regenerated before bind is followed at bind (the one-shot check)", () => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    awarenesses.push(awareness);
    awareness.setLocalStateField("user", { name: "Ada" });
    regenerate(doc);
    expect(awareness.clientID).not.toBe(doc.clientID);
    const access = createCollabAccessController({
      socket: { shouldConnect: true, status: WebSocketStatus.Connected, connect: async () => {}, disconnect: () => {}, on: () => {}, off: () => {} } as any,
      initialToken: TOKEN,
      refetchToken: async () => ({ isSuccess: true, data: { token: FRESH } }),
      onState: () => {},
      markDisconnected: () => {},
      network: null,
    });
    access.bind({ configuration: {}, detach: () => {}, on: () => {}, off: () => {}, document: doc, awareness });
    expect(awareness.clientID).toBe(doc.clientID);
    expect(awareness.getLocalState()).toEqual({ user: { name: "Ada" } });
    access.destroy();
  });

  it("after destroy(), a regeneration leaves the awareness alone (the listener is gone)", () => {
    const { doc, awareness, access, sent } = bound();
    access.destroy();
    const old = regenerate(doc);
    expect(awareness.clientID).toBe(old);
    expect(sent).toEqual([]);
  });

  it("a provider without a document or an awareness binds and destroys without throwing", () => {
    const access = createCollabAccessController({
      socket: { shouldConnect: true, status: WebSocketStatus.Connected, connect: async () => {}, disconnect: () => {}, on: () => {}, off: () => {} } as any,
      initialToken: TOKEN,
      refetchToken: async () => ({ isSuccess: true, data: { token: FRESH } }),
      onState: () => {},
      markDisconnected: () => {},
      network: null,
    });
    expect(() => access.bind({ configuration: {}, detach: () => {}, on: () => {}, off: () => {} })).not.toThrow();
    expect(() => access.destroy()).not.toThrow();
  });
});

// cccvu/wiki-v2#536 — the revalidator closes a narrowed writer's document (Hocuspocus's default reason); the controller
// reconnects at once and the server authenticates it read-only. What was typed in that round trip stays in this
// browser's copy: it is sent with the reconnect's sync, Hocuspocus 4.7.1 answers a read-only connection's Step2 or
// Update with SyncStatus(false) without applying it, so the copy stays dirty.
describe("demoted through the real provider (#536)", () => {
  it("re-authenticated read-only: demoted, not editable; the round trip's edit is sent, nacked and kept dirty", async () => {
    const store = new Map<string, unknown>();
    const { access, ydoc } = setup({
      local: (doc) => ({
        doc,
        get: async (key: string) => store.get(key),
        set: async (key: string, value: number) => void store.set(key, value),
      }),
    });
    const serverDoc = new Y.Doc();
    serverDoc.getText("t").insert(0, "server content");
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    first.receive(serverFrames.syncStep2(DOC, serverDoc));
    first.receive(serverFrames.syncStatus(DOC));
    await flush();
    expect(access.state.wasWritable).toBe(true);
    expect(await access.isCopyDirty()).toBe(false);

    first.receive(serverFrames.close(DOC, "Server closed the connection"));
    await flush();
    ydoc.getText("t").insert(0, "typed in the round trip ");
    expect(collabAllowsEditing(access.state)).toBe(true); // nothing says read-only until the server answers
    const second = await openLatest();
    expect(sockets()).toHaveLength(2);
    second.receive(serverFrames.authenticated(DOC, "readonly"));
    second.receive(serverFrames.syncStep1(DOC, serverDoc));
    await flush();
    expect(access.state.demoted).toBe(true);
    expect(collabAllowsEditing(access.state)).toBe(false);

    const sent = new Y.Doc();
    Y.applyUpdate(sent, Y.encodeStateAsUpdate(serverDoc));
    applyClientSync(second, sent);
    expect(sent.getText("t").toString()).toContain("typed in the round trip"); // the edit went out
    second.receive(serverFrames.syncStatus(DOC, false));
    second.receive(serverFrames.syncStatus(DOC, false));
    await flush();
    expect(ydoc.getText("t").toString()).toContain("typed in the round trip"); // still shown in this browser
    expect(await access.isCopyDirty()).toBe(true);
    expect(access.state.demotedUnsaved).toBe(true); // the notice says those edits were not saved
  });

  it("re-authenticated read-only with nothing typed: the copy settles clean, so nothing is called unsaved", async () => {
    const store = new Map<string, unknown>();
    const { access } = setup({
      local: (doc) => ({
        doc,
        get: async (key: string) => store.get(key),
        set: async (key: string, value: number) => void store.set(key, value),
      }),
    });
    const serverDoc = new Y.Doc();
    serverDoc.getText("t").insert(0, "server content");
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    first.receive(serverFrames.syncStep2(DOC, serverDoc));
    first.receive(serverFrames.syncStatus(DOC));
    await flush();
    first.receive(serverFrames.close(DOC, "Server closed the connection"));
    await flush();
    const second = await openLatest();
    second.receive(serverFrames.authenticated(DOC, "readonly"));
    second.receive(serverFrames.syncStep1(DOC, serverDoc));
    second.receive(serverFrames.syncStep2(DOC, serverDoc));
    second.receive(serverFrames.syncStatus(DOC)); // its Step1, and its Step2 answer held nothing new: both applied
    second.receive(serverFrames.syncStatus(DOC));
    await flush();
    expect(access.state.demoted).toBe(true);
    expect(await access.isCopyDirty()).toBe(false);
    expect(access.state.demotedUnsaved).toBe(false);
  });

  // Only the latest dirty read applies: a slow marker read issued at the read-only authentication, before the Step2
  // was acknowledged, must not land after the later reads and mark a clean copy unsaved.
  it("a stale dirty read that resolves last is discarded: the copy stays clean", async () => {
    const store = new Map<string, unknown>();
    let holdNextRead = false;
    let releaseHeld: ((marker: unknown) => void) | null = null;
    const { access } = setup({
      local: (doc) => ({
        doc,
        get: async (key: string) => {
          if (!holdNextRead) return store.get(key);
          holdNextRead = false;
          return new Promise((resolve) => (releaseHeld = resolve));
        },
        set: async (key: string, value: number) => void store.set(key, value),
      }),
    });
    const serverDoc = new Y.Doc();
    serverDoc.getText("t").insert(0, "server content");
    const first = await openLatest();
    first.receive(serverFrames.authenticated(DOC));
    first.receive(serverFrames.syncStep2(DOC, serverDoc));
    first.receive(serverFrames.syncStatus(DOC));
    await flush();
    first.receive(serverFrames.close(DOC, "Server closed the connection"));
    await flush();
    const second = await openLatest();
    holdNextRead = true; // the read the read-only authentication issues
    second.receive(serverFrames.authenticated(DOC, "readonly"));
    await flush();
    expect(access.state.demoted).toBe(true);
    expect(releaseHeld).not.toBeNull();
    second.receive(serverFrames.syncStep1(DOC, serverDoc));
    second.receive(serverFrames.syncStep2(DOC, serverDoc));
    second.receive(serverFrames.syncStatus(DOC));
    second.receive(serverFrames.syncStatus(DOC)); // later reads: clean
    await flush();
    expect(access.state.demotedUnsaved).toBe(false);
    releaseHeld!(1); // the stale read answers dirty, last
    await flush();
    expect(access.state.demotedUnsaved).toBe(false);
  });
});
