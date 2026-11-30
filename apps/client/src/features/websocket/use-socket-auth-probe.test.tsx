// CCC (wiki-v2 #830) — NOT upstream Docmost code.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createStore, Provider, type PrimitiveAtom } from "jotai";
import type { Socket } from "socket.io-client";
import { socketAtom } from "@/features/websocket/atoms/socket-atom.ts";
import {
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
    getMyInfo.mockRejectedValue(new Error("401"));
    const { socket } = fakeSocket();
    mount(socket);
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(getMyInfo).toHaveBeenCalledTimes(1);
    expect(socket.connect).not.toHaveBeenCalled();
  });

  it("a second server disconnect within the gap does not probe; one after the gap does", async () => {
    getMyInfo.mockResolvedValue({});
    const { socket } = fakeSocket();
    mount(socket);
    socket.emit("disconnect", "io server disconnect");
    await flush();
    clock += REDIAL_MIN_GAP_MS - 1;
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(getMyInfo).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    clock += 1;
    socket.emit("disconnect", "io server disconnect");
    await flush();
    expect(getMyInfo).toHaveBeenCalledTimes(2);
    expect(socket.connect).toHaveBeenCalledTimes(2);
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
