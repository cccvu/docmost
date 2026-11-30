// CCC (wiki-v2 #830) — NOT upstream Docmost code.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createStore, Provider, type PrimitiveAtom } from "jotai";
import type { Socket } from "socket.io-client";
import { socketAtom } from "@/features/websocket/atoms/socket-atom.ts";
import {
  REDIAL_BACKOFF_MAX_MS,
  REDIAL_BUSY_RETRY_MS,
  isTransientProbeFailure,
  redialBackoffMs,
  REDIAL_MIN_GAP_MS,
  SOCKET_AUTH_PROBE_AFTER,
  useSocketAuthProbe,
} from "./use-socket-auth-probe";

// The client builds without strictNullChecks, so `atom<Socket | null>(null)` types as read-only there.
const writableSocketAtom = socketAtom as unknown as PrimitiveAtom<Socket | null>;

const getMyInfo = vi.fn();
vi.mock("@/features/user/services/user-service", () => ({
  getMyInfo: () => getMyInfo(),
}));

type Handler = (...args: unknown[]) => void;
class Emitter {
  private handlers = new Map<string, Set<Handler>>();
  on(event: string, fn: Handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(fn);
    return this;
  }
  off(event: string, fn: Handler) {
    this.handlers.get(event)?.delete(fn);
    return this;
  }
  emit(event: string, ...args: unknown[]) {
    for (const fn of [...(this.handlers.get(event) ?? [])]) fn(...args);
  }
  count() {
    let n = 0;
    for (const set of this.handlers.values()) n += set.size;
    return n;
  }
}

function fakeSocket() {
  const manager = new Emitter();
  const socket = Object.assign(new Emitter(), {
    connected: false,
    io: manager,
    connect: vi.fn(),
  });
  return { socket, manager };
}

function deferred() {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** What the api client rejects with once a 401 was not recoverable (it has already re-minted or redirected). */
const httpError = (status: number) => Object.assign(new Error(String(status)), { isAxiosError: true, response: { status } });
const unauthorized = () => httpError(401);
const unavailable = () => httpError(503);

function mount(socket: ReturnType<typeof fakeSocket>["socket"]) {
  const store = createStore();
  store.set(writableSocketAtom, socket as unknown as Socket);
  const wrapper = ({ children }: React.PropsWithChildren) => (
    <Provider store={store}>{children}</Provider>
  );
  return { store, ...renderHook(() => useSocketAuthProbe(), { wrapper }) };
}

const flush = () => act(async () => {});
const fail = (manager: Emitter, n: number) => {
  for (let i = 0; i < n; i++) manager.emit("reconnect_error");
};

beforeEach(() => {
  getMyInfo.mockReset();
});

describe("useSocketAuthProbe (wiki-v2 #830)", () => {
  it("probes /users/me exactly once after the third consecutive reconnect error", async () => {
    getMyInfo.mockResolvedValue({});
    const { socket, manager } = fakeSocket();
    mount(socket);
    fail(manager, SOCKET_AUTH_PROBE_AFTER - 1);
    expect(getMyInfo).not.toHaveBeenCalled();
    fail(manager, 1);
    expect(getMyInfo).toHaveBeenCalledTimes(1);
    await flush();
  });

  it("never starts a second probe while one is in flight", async () => {
    const pending = deferred();
    getMyInfo.mockReturnValue(pending.promise);
    const { socket, manager } = fakeSocket();
    mount(socket);
    fail(manager, SOCKET_AUTH_PROBE_AFTER);
    fail(manager, SOCKET_AUTH_PROBE_AFTER * 2);
    expect(getMyInfo).toHaveBeenCalledTimes(1);
    pending.resolve({});
    await flush();
  });

  it("a successful probe resets the count: the next one needs three more errors", async () => {
    getMyInfo.mockResolvedValue({});
    const { socket, manager } = fakeSocket();
    mount(socket);
    fail(manager, SOCKET_AUTH_PROBE_AFTER);
    await flush();
    fail(manager, SOCKET_AUTH_PROBE_AFTER - 1);
    expect(getMyInfo).toHaveBeenCalledTimes(1);
    fail(manager, 1);
    expect(getMyInfo).toHaveBeenCalledTimes(2);
    await flush();
  });

  it("a failed probe is swallowed and does not stop later probes", async () => {
    getMyInfo.mockRejectedValueOnce(new Error("503")).mockResolvedValue({});
    const { socket, manager } = fakeSocket();
    mount(socket);
    fail(manager, SOCKET_AUTH_PROBE_AFTER);
    await flush();
    fail(manager, SOCKET_AUTH_PROBE_AFTER);
    expect(getMyInfo).toHaveBeenCalledTimes(2);
    await flush();
  });

  it("connect and reconnect reset the count", async () => {
    getMyInfo.mockResolvedValue({});
    const { socket, manager } = fakeSocket();
    mount(socket);
    fail(manager, SOCKET_AUTH_PROBE_AFTER - 1);
    socket.emit("connect");
    fail(manager, SOCKET_AUTH_PROBE_AFTER - 1);
    manager.emit("reconnect");
    fail(manager, SOCKET_AUTH_PROBE_AFTER - 1);
    expect(getMyInfo).not.toHaveBeenCalled();
  });

  it("does not probe while the socket is connected", () => {
    const { socket, manager } = fakeSocket();
    socket.connected = true;
    mount(socket);
    fail(manager, SOCKET_AUTH_PROBE_AFTER * 2);
    expect(getMyInfo).not.toHaveBeenCalled();
  });

  it("removes its listeners on unmount and on a socket change", () => {
    const first = fakeSocket();
    const { store, unmount } = mount(first.socket);
    expect(first.manager.count()).toBe(2);
    expect(first.socket.count()).toBe(2); // connect + disconnect (#751)

    const second = fakeSocket();
    act(() => store.set(writableSocketAtom, second.socket as unknown as Socket));
    expect(first.manager.count()).toBe(0);
    expect(first.socket.count()).toBe(0);
    expect(second.manager.count()).toBe(2);

    unmount();
    expect(second.manager.count()).toBe(0);
    expect(second.socket.count()).toBe(0);
    fail(second.manager, SOCKET_AUTH_PROBE_AFTER);
    second.socket.emit("disconnect", "io server disconnect");
    expect(getMyInfo).not.toHaveBeenCalled();
  });
});

// wiki-v2 #751 / #865: socket.io-client never reconnects after a server disconnect (the sweep closing a dead
// session's socket, a refused handshake). The tab checks its session and, only if that succeeds, dials once.
describe("useSocketAuthProbe: redial after a server disconnect (wiki-v2 #751)", () => {
  let clock = 0;
  beforeEach(() => {
    clock = 1_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a server disconnect probes /users/me and then connects once", async () => {
    const pending = deferred();
    getMyInfo.mockReturnValue(pending.promise);
    const { socket } = fakeSocket();
    mount(socket);
    socket.emit("disconnect", "io server disconnect");
    expect(getMyInfo).toHaveBeenCalledTimes(1);
    expect(socket.connect).not.toHaveBeenCalled(); // never before the probe answers
    pending.resolve({});
    await flush();
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });

  it("a rejected probe never connects", async () => {
    getMyInfo.mockRejectedValue(unauthorized());
    const { socket } = fakeSocket();
    mount(socket);
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(getMyInfo).toHaveBeenCalledTimes(1);
    expect(socket.connect).not.toHaveBeenCalled();
  });

  it("a second server disconnect within the gap does not probe at once; it redials once when the gap ends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      getMyInfo.mockResolvedValue({});
      const { socket } = fakeSocket();
      mount(socket);
      socket.emit("disconnect", "io server disconnect");
      await flush();
      clock += REDIAL_MIN_GAP_MS - 1;
      socket.emit("disconnect", "io server disconnect");
      socket.emit("disconnect", "io server disconnect"); // a third inside the gap arms nothing more
      await flush();
      expect(getMyInfo).toHaveBeenCalledTimes(1);
      expect(socket.connect).toHaveBeenCalledTimes(1);
      clock += 1;
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(getMyInfo).toHaveBeenCalledTimes(2);
      expect(socket.connect).toHaveBeenCalledTimes(2);
      clock += 10 * REDIAL_MIN_GAP_MS;
      await act(async () => {
        vi.advanceTimersByTime(10 * REDIAL_MIN_GAP_MS);
      });
      expect(getMyInfo).toHaveBeenCalledTimes(2); // exactly one deferred attempt
    } finally {
      vi.useRealTimers();
    }
  });

  it("a redial the server refuses 10 s later is retried at the end of the gap and ends connected", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      getMyInfo.mockResolvedValue({});
      const { socket } = fakeSocket();
      socket.connect.mockImplementation(() => undefined); // the handshake is refused: still disconnected
      mount(socket);
      socket.emit("disconnect", "io server disconnect");
      await flush();
      expect(socket.connect).toHaveBeenCalledTimes(1);
      clock += 10_000;
      socket.emit("disconnect", "io server disconnect"); // the refusal (a brief fork DB failure)
      await flush();
      expect(socket.connect).toHaveBeenCalledTimes(1);
      socket.connect.mockImplementation(() => {
        socket.connected = true; // the DB is back: this handshake is accepted
      });
      clock += REDIAL_MIN_GAP_MS - 10_000;
      await act(async () => {
        vi.advanceTimersByTime(REDIAL_MIN_GAP_MS - 10_000);
      });
      expect(getMyInfo).toHaveBeenCalledTimes(2);
      expect(socket.connect).toHaveBeenCalledTimes(2);
      expect(socket.connected).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a server disconnect while another probe is in flight redials once that probe has settled", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const first = deferred();
      getMyInfo.mockReturnValueOnce(first.promise).mockResolvedValue({});
      const { socket, manager } = fakeSocket();
      mount(socket);
      fail(manager, SOCKET_AUTH_PROBE_AFTER); // a reconnect-error probe is out
      socket.emit("disconnect", "io server disconnect");
      expect(getMyInfo).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.advanceTimersByTime(REDIAL_BUSY_RETRY_MS); // still out: looks again later
      });
      expect(getMyInfo).toHaveBeenCalledTimes(1);
      first.resolve({});
      await flush();
      expect(socket.connect).not.toHaveBeenCalled(); // that probe was not a redial
      await act(async () => {
        vi.advanceTimersByTime(REDIAL_BUSY_RETRY_MS);
      });
      await flush();
      expect(getMyInfo).toHaveBeenCalledTimes(2);
      expect(socket.connect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a deferred redial is cancelled by a connect and by unmount; a probe the session refused arms nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      getMyInfo.mockResolvedValue({});
      const a = fakeSocket();
      mount(a.socket);
      a.socket.emit("disconnect", "io server disconnect");
      await flush();
      a.socket.emit("disconnect", "io server disconnect"); // arms the deferred redial
      a.socket.emit("connect");
      clock += REDIAL_MIN_GAP_MS;
      await act(async () => {
        vi.advanceTimersByTime(REDIAL_MIN_GAP_MS);
      });
      expect(getMyInfo).toHaveBeenCalledTimes(1);

      const b = fakeSocket();
      const mounted = mount(b.socket);
      b.socket.emit("disconnect", "io server disconnect"); // a new hook: its own gap, so this one probes
      await flush();
      b.socket.emit("disconnect", "io server disconnect"); // inside b's gap: deferred
      mounted.unmount();
      clock += REDIAL_MIN_GAP_MS;
      await act(async () => {
        vi.advanceTimersByTime(REDIAL_MIN_GAP_MS);
      });
      expect(getMyInfo).toHaveBeenCalledTimes(2);
      expect(b.socket.connect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      getMyInfo.mockReset();
      getMyInfo.mockRejectedValue(unauthorized());
      clock += 10 * REDIAL_MIN_GAP_MS;
      const c = fakeSocket();
      mount(c.socket);
      c.socket.emit("disconnect", "io server disconnect");
      await flush();
      clock += 10 * REDIAL_MIN_GAP_MS;
      await act(async () => {
        vi.advanceTimersByTime(10 * REDIAL_MIN_GAP_MS);
      });
      expect(getMyInfo).toHaveBeenCalledTimes(1);
      expect(c.socket.connect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the first server disconnect probes even when the monotonic clock starts near 0", async () => {
    clock = 5; // performance.now() starts near 0: the gap state starts at -Infinity, never 0
    getMyInfo.mockResolvedValue({});
    const { socket } = fakeSocket();
    mount(socket);
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(getMyInfo).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });

  it("a probe that fails transiently (the fork DB still down) retries with a growing wait and ends connected", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      getMyInfo.mockRejectedValueOnce(unavailable()).mockRejectedValueOnce(unavailable()).mockResolvedValue({});
      const { socket } = fakeSocket();
      socket.connect.mockImplementation(() => {
        socket.connected = true;
      });
      mount(socket);
      socket.emit("disconnect", "io server disconnect"); // the sweep closed it while the DB was failing
      await flush();
      expect(getMyInfo).toHaveBeenCalledTimes(1);
      const step = async (ms: number) => {
        clock += ms;
        await act(async () => {
          vi.advanceTimersByTime(ms);
        });
        await flush();
      };
      await step(REDIAL_MIN_GAP_MS - 1);
      expect(getMyInfo).toHaveBeenCalledTimes(1);
      await step(1); // first retry: one gap later
      expect(getMyInfo).toHaveBeenCalledTimes(2);
      await step(2 * REDIAL_MIN_GAP_MS - 1);
      expect(getMyInfo).toHaveBeenCalledTimes(2); // second retry waits twice as long
      await step(1);
      expect(getMyInfo).toHaveBeenCalledTimes(3);
      expect(socket.connect).toHaveBeenCalledTimes(1);
      expect(socket.connected).toBe(true);
      await step(REDIAL_BACKOFF_MAX_MS * 4);
      expect(getMyInfo).toHaveBeenCalledTimes(3); // connected: nothing more
    } finally {
      vi.useRealTimers();
    }
  });

  it("backoff: doubles from the gap, caps at REDIAL_BACKOFF_MAX_MS, adds at most 25% jitter; transient = no answer, 429, 5xx", () => {
    expect(redialBackoffMs(1, () => 0)).toBe(REDIAL_MIN_GAP_MS);
    expect(redialBackoffMs(2, () => 0)).toBe(2 * REDIAL_MIN_GAP_MS);
    expect(redialBackoffMs(3, () => 0)).toBe(4 * REDIAL_MIN_GAP_MS);
    expect(redialBackoffMs(50, () => 0)).toBe(REDIAL_BACKOFF_MAX_MS);
    expect(redialBackoffMs(50, () => 0.999999)).toBeLessThanOrEqual(REDIAL_BACKOFF_MAX_MS * 1.25);
    expect(redialBackoffMs(1, () => 0.5)).toBe(REDIAL_MIN_GAP_MS * 1.125);
    expect(isTransientProbeFailure(new Error("not an HTTP error"))).toBe(true);
    expect(isTransientProbeFailure(Object.assign(new Error("Network Error"), { isAxiosError: true }))).toBe(true); // no answer
    expect(isTransientProbeFailure(httpError(503))).toBe(true);
    expect(isTransientProbeFailure(httpError(429))).toBe(true);
    expect(isTransientProbeFailure(httpError(401))).toBe(false);
    expect(isTransientProbeFailure(httpError(403))).toBe(false);
  });

  it.each(["transport close", "ping timeout", "io client disconnect", "transport error"])(
    "reason '%s' does not probe (the manager retries itself, or the client chose it)",
    async (reason) => {
      getMyInfo.mockResolvedValue({});
      const { socket } = fakeSocket();
      mount(socket);
      socket.emit("disconnect", reason);
      await flush();
      expect(getMyInfo).not.toHaveBeenCalled();
      expect(socket.connect).not.toHaveBeenCalled();
    },
  );

  it("a probe that resolves after unmount, or once the socket is connected again, does not dial", async () => {
    const pending = deferred();
    getMyInfo.mockReturnValue(pending.promise);
    const a = fakeSocket();
    const mounted = mount(a.socket);
    a.socket.emit("disconnect", "io server disconnect");
    mounted.unmount();
    pending.resolve({});
    await flush();
    expect(a.socket.connect).not.toHaveBeenCalled();

    const again = deferred();
    getMyInfo.mockReturnValue(again.promise);
    const b = fakeSocket();
    mount(b.socket);
    b.socket.emit("disconnect", "io server disconnect");
    b.socket.connected = true;
    again.resolve({});
    await flush();
    expect(b.socket.connect).not.toHaveBeenCalled();
  });
});
