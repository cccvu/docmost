import { FakeRedisBus } from './redis-bus.testkit';
import {
  CLAIM_OR_RENEW_LUA,
  CollabLeases,
  LEASE_MARGIN_MS,
  leaseLoadRefusal,
  parseLeaseOwner,
  type LeaseRedis,
} from './collab-lease';

/**
 * wiki-v2 #999: the lease bookkeeping on its own (the two-node behaviour is redis-sync-two-node.spec.ts). jest's fake
 * clock moves `performance.now()` and the bus's key expiry together.
 */
const TTL = 10_000;
const DOC = 'page.00000000-0000-4000-8000-000000000999';

function leases(redis: LeaseRedis, opts: { resident?: () => boolean } = {}) {
  const lost: string[] = [];
  const lines: string[] = [];
  const book = new CollabLeases({
    redis,
    serverId: 'me',
    ttlMs: TTL,
    keyOf: (d) => `collabLock:${d}`,
    resident: opts.resident ?? (() => true),
    onLost: (d) => lost.push(d),
    logger: { warn: (l: string) => lines.push(l) },
  });
  return { book, lost, lines };
}

/** A Redis whose answers wait for the test to release them (a slow reply). */
function slowRedis(bus: FakeRedisBus) {
  const pending: Array<() => void> = [];
  const real = bus.client();
  const redis: LeaseRedis = {
    eval: (...args) => new Promise((resolve, reject) => pending.push(() => real.eval(...args).then(resolve, reject))),
  };
  return { redis, answerAll: () => pending.splice(0).forEach((f) => f()), pending: () => pending.length };
}

describe('#999 CollabLeases', () => {
  let bus: FakeRedisBus;
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    bus = new FakeRedisBus();
  });
  afterEach(() => jest.useRealTimers());

  it('the deadline runs from the claim\'s SEND time: a slow reply never stretches it', async () => {
    const { redis, answerAll } = slowRedis(bus);
    const { book } = leases(redis);
    const acquired = book.acquire(DOC);
    await jest.advanceTimersByTimeAsync(3_000); // the reply takes 3 s
    expect(book.holds(DOC)).toBe(false); // nothing confirmed yet
    answerAll();
    await expect(acquired).resolves.toBe(true);
    expect(book.holds(DOC)).toBe(true);
    // stop answering: the renewals stay pending
    await jest.advanceTimersByTimeAsync(TTL - LEASE_MARGIN_MS - 3_000 - 1);
    expect(book.holds(DOC)).toBe(true);
    await jest.advanceTimersByTimeAsync(1);
    expect(book.holds(DOC)).toBe(false); // send time + TTL - margin (a reply-time deadline would run 3 s longer)
  });

  it('another owner refuses the claim: no lease, no renewal; Redis errors are unknown, never a loss', async () => {
    bus.write('collabLock:' + DOC, 'v2:other', TTL);
    const { book, lost } = leases(bus.client());
    await expect(book.acquire(DOC)).resolves.toBe(false);
    expect(book.holds(DOC)).toBe(false);
    expect(book.lost(DOC)).toBe(false);
    expect(jest.getTimerCount()).toBe(0);

    const failing: LeaseRedis = { eval: () => Promise.reject(new Error('ECONNRESET')) };
    await expect(leases(failing).book.acquire(DOC)).resolves.toBe(false); // a load is refused when Redis cannot confirm

    // held, then Redis fails: the lease lapses at its deadline, nothing is closed
    bus.remove('collabLock:' + DOC);
    let fail = false;
    const real = bus.client();
    const flaky: LeaseRedis = { eval: (...a) => (fail ? Promise.reject(new Error('down')) : real.eval(...a)) };
    const held = leases(flaky);
    await expect(held.book.acquire(DOC)).resolves.toBe(true);
    fail = true;
    await jest.advanceTimersByTimeAsync(TTL);
    expect(held.book.holds(DOC)).toBe(false);
    expect(held.book.lost(DOC)).toBe(false);
    expect(held.lost).toEqual([]);
    fail = false; // Redis is back (its key gone, as after a restart): the next renewal recreates it
    await jest.advanceTimersByTimeAsync(TTL / 2);
    expect(held.book.holds(DOC)).toBe(true);
    expect(bus.read('collabLock:' + DOC)).toBe('v2:me');
  });

  // The re-claim at the end is deliberate (#1020): it is how a copy that stays resident here (its store failing, or no
  // other node left to take the page) serves the page again once the other owner lets the key go. Holding it while lost
  // is never possible: holds() is false from the losing answer until a later claim confirms the key is ours again.
  it('a renewal that finds another owner is a loss: logged once, onLost on every such tick, and it holds again once the key is free', async () => {
    const { book, lost, lines } = leases(bus.client());
    await book.acquire(DOC);
    bus.write('collabLock:' + DOC, 'v2:other', 3 * TTL); // another node took the key
    await jest.advanceTimersByTimeAsync(TTL / 2);
    expect(book.holds(DOC)).toBe(false);
    expect(book.lost(DOC)).toBe(true);
    await jest.advanceTimersByTimeAsync(TTL / 2);
    expect(lost).toEqual([DOC, DOC]);
    expect(lines.filter((l) => l.startsWith('COLLAB_LEASE_LOST '))).toHaveLength(1);
    expect(JSON.parse(lines[0].slice('COLLAB_LEASE_LOST '.length))).toEqual({ documentName: DOC, serverId: 'me' });
    bus.remove('collabLock:' + DOC); // the other node released it
    await jest.advanceTimersByTimeAsync(TTL / 2);
    expect(book.lost(DOC)).toBe(false);
    expect(book.holds(DOC)).toBe(true);
  });

  it('one renewal at a time: while Redis does not answer, the ticks queue no further claims (#1020)', async () => {
    const { redis, answerAll, pending } = slowRedis(bus);
    const { book } = leases(redis);
    const acquired = book.acquire(DOC);
    answerAll();
    await expect(acquired).resolves.toBe(true);
    await jest.advanceTimersByTimeAsync(6 * (TTL / 2)); // six ticks, none answered
    expect(pending()).toBe(1);
    expect(book.holds(DOC)).toBe(false); // the unanswered renewal never stretches the deadline
    answerAll(); // Redis answers: the next tick renews again
    await jest.advanceTimersByTimeAsync(TTL / 2);
    expect(pending()).toBe(1);
    answerAll();
    await jest.advanceTimersByTimeAsync(0);
    expect(book.holds(DOC)).toBe(true);
  });

  it('a refused claim is logged COLLAB_LEASE_REFUSED with its reason, at most once a minute per document and reason (#1020)', async () => {
    bus.write('collabLock:' + DOC, 'v2:other', 10 * 60_000);
    const { book, lines } = leases(bus.client());
    await expect(book.acquire(DOC)).resolves.toBe(false);
    await expect(book.acquire(DOC)).resolves.toBe(false); // the same minute: counted, not written
    const refused = (l: string) => l.startsWith('COLLAB_LEASE_REFUSED ');
    expect(lines.filter(refused)).toEqual([`COLLAB_LEASE_REFUSED ${JSON.stringify({ documentName: DOC, reason: 'other_owner' })}`]);
    await jest.advanceTimersByTimeAsync(60_000); // the window ends: one summary line for the one held back
    expect(lines.filter(refused)).toEqual([
      `COLLAB_LEASE_REFUSED ${JSON.stringify({ documentName: DOC, reason: 'other_owner' })}`,
      `COLLAB_LEASE_REFUSED ${JSON.stringify({ documentName: DOC, reason: 'other_owner', suppressed: 1 })}`,
    ]);

    const down = leases({ eval: () => Promise.reject(new Error('ECONNRESET')) });
    await expect(down.book.acquire(DOC)).resolves.toBe(false);
    expect(down.lines).toEqual([`COLLAB_LEASE_REFUSED ${JSON.stringify({ documentName: DOC, reason: 'redis_unavailable' })}`]);

    // wiki-v2 #1092: an answer the script never gives is its own reason, never "Redis unavailable"
    for (const odd of [2, 'OK', null, -1]) {
      const strange = leases({ eval: () => Promise.resolve(odd) });
      await expect(strange.book.acquire(DOC)).resolves.toBe(false);
      expect(strange.lines).toEqual([`COLLAB_LEASE_REFUSED ${JSON.stringify({ documentName: DOC, reason: 'unexpected_reply' })}`]);
    }

    const held = leases(new FakeRedisBus().client());
    await expect(held.book.acquire(DOC)).resolves.toBe(true);
    expect(held.lines).toEqual([]); // a granted claim writes nothing
  });

  // wiki-v2 #1092: one document's window holds back each reason apart, and each summary names its reason.
  it('a window summary names the reason it held back, one summary per reason', async () => {
    let reply: () => Promise<unknown> = () => Promise.resolve(0);
    const { book, lines } = leases({ eval: () => reply() });
    for (let i = 0; i < 3; i++) await book.acquire(DOC);
    reply = () => Promise.reject(new Error('ETIMEDOUT'));
    for (let i = 0; i < 2; i++) await book.acquire(DOC);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(lines).toEqual([
      `COLLAB_LEASE_REFUSED ${JSON.stringify({ documentName: DOC, reason: 'other_owner' })}`,
      `COLLAB_LEASE_REFUSED ${JSON.stringify({ documentName: DOC, reason: 'redis_unavailable' })}`,
      `COLLAB_LEASE_REFUSED ${JSON.stringify({ documentName: DOC, reason: 'other_owner', suppressed: 2 })}`,
      `COLLAB_LEASE_REFUSED ${JSON.stringify({ documentName: DOC, reason: 'redis_unavailable', suppressed: 1 })}`,
    ]);
  });

  it('a lease whose document is neither loaded nor loading is released at its next tick (a load that failed after its claim)', async () => {
    let resident = true;
    const { book } = leases(bus.client(), { resident: () => resident });
    await book.acquire(DOC);
    resident = false;
    await jest.advanceTimersByTimeAsync(TTL / 2);
    expect(bus.read('collabLock:' + DOC)).toBeNull();
    expect(book.holds(DOC)).toBe(false);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('a pinned lease (lockDocument) is kept without a resident document', async () => {
    const { book } = leases(bus.client(), { resident: () => false });
    await book.acquire(DOC, true);
    await jest.advanceTimersByTimeAsync(3 * TTL);
    expect(book.holds(DOC)).toBe(true);
    await expect(book.release(DOC)).resolves.toBe(1);
    expect(bus.read('collabLock:' + DOC)).toBeNull();
  });

  it('a new lifetime supersedes the old one: one renewal timer, and the old lifetime\'s late answer changes nothing', async () => {
    const { redis, answerAll } = slowRedis(bus);
    const { book } = leases(redis);
    const first = book.acquire(DOC);
    const second = book.acquire(DOC);
    answerAll();
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(jest.getTimerCount()).toBe(1);
    expect(book.holds(DOC)).toBe(true);
  });

  it('only our value is renewed or released (the Lua text is the one the bus models)', async () => {
    const client = bus.client();
    bus.write('collabLock:' + DOC, 'v2:other', TTL);
    await expect(client.eval(CLAIM_OR_RENEW_LUA, 1, 'collabLock:' + DOC, 'v2:me', TTL)).resolves.toBe(0);
    const { book } = leases(client);
    await expect(book.release(DOC)).resolves.toBe(0);
    expect(bus.read('collabLock:' + DOC)).toBe('v2:other');
    await expect(client.eval('return 1', 1, 'k')).rejects.toThrow(/unknown script/);
  });

  it('parses lease values: `v2:<id>` is a #999 owner, a plain value a pre-#999 one, nothing is no owner', () => {
    expect(parseLeaseOwner('v2:collab-a-1')).toEqual({ serverId: 'collab-a-1', v1: false });
    expect(parseLeaseOwner('collab-a-1')).toEqual({ serverId: 'collab-a-1', v1: true });
    expect(parseLeaseOwner(null)).toBeNull();
    expect(parseLeaseOwner('')).toBeNull();
  });

  it('a pre-#999 owner is logged COLLAB_LEASE_FOREIGN_V1 at most once a minute per document', () => {
    const { book, lines } = leases(bus.client());
    expect(book.ownerOf(DOC, 'collab-old')).toBe('collab-old');
    expect(book.ownerOf(DOC, 'collab-old')).toBe('collab-old');
    expect(book.ownerOf(DOC, 'v2:collab-new')).toBe('collab-new');
    expect(book.ownerOf(DOC, null)).toBeNull();
    expect(lines).toEqual([`COLLAB_LEASE_FOREIGN_V1 ${JSON.stringify({ documentName: DOC, owner: 'collab-old' })}`]);
  });

  it('a refused load: a socket\'s tries later, a direct connection\'s is the compacting refusal (the API\'s 503)', () => {
    expect(leaseLoadRefusal(new Headers({ 'sec-websocket-key': 'k' }))).toEqual({ reason: 'ccc:collab-load-try-later' });
    expect(leaseLoadRefusal(new Request('http://localhost').headers)).toEqual({ reason: 'ccc:collab-page-compacting' });
    expect(leaseLoadRefusal(undefined)).toEqual({ reason: 'ccc:collab-page-compacting' });
  });
});
