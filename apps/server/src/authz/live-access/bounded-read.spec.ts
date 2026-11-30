import {
  ABANDONED_READ_FORGET_MS,
  createPlaneReader,
  createReadBudget,
  MAX_ABANDONED_READS,
  PASS_DEADLINE_MS,
  READ_TIMEOUT_MS,
} from './bounded-read';

/**
 * CCC authorization integration test (wiki-v2 #751, PR 972 review ARCH6) — the live-access sweep's bounded read,
 * directly: the per-read timeout and plane deadline, and the per-kind circuit breaker over abandoned reads (the cap,
 * the canary and the reads that wait for it, a success clearing only its own kind, the generation guard, the forget).
 * `live-access.revalidator.spec.ts` covers the same rules through whole passes.
 */
let clock = 1_000_000;
beforeEach(() => {
  jest.useFakeTimers();
  clock = 1_000_000;
  jest.spyOn(performance, 'now').mockImplementation(() => clock);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function advance(ms: number): Promise<void> {
  clock += ms;
  await jest.advanceTimersByTimeAsync(ms);
}

/** A read the test settles by hand; `calls` counts how many were issued. */
function manual<T>() {
  const pending: Array<{ resolve: (v: T) => void; reject: (e: unknown) => void }> = [];
  const calls = { n: 0 };
  const read = () =>
    new Promise<T>((resolve, reject) => {
      calls.n++;
      pending.push({ resolve, reject });
    });
  return { read, pending, calls };
}

/** Fill `kind`'s cap: MAX_ABANDONED_READS reads that time out and never settle. */
async function fillCap(budget: ReturnType<typeof createReadBudget>, kind: 'user' | 'session' | 'page' | 'lineage') {
  const read = createPlaneReader(budget, clock);
  const hung = manual<string>();
  const answers = Array.from({ length: MAX_ABANDONED_READS }, () => read(kind, hung.read));
  await advance(READ_TIMEOUT_MS);
  expect(await Promise.all(answers)).toEqual(Array(MAX_ABANDONED_READS).fill('error'));
  expect(budget[kind].count).toBe(MAX_ABANDONED_READS);
  return hung;
}

describe('bounded read: timeouts and the plane deadline', () => {
  it('answers the value, or error on a rejection, a synchronous throw, or no answer within READ_TIMEOUT_MS', async () => {
    const budget = createReadBudget();
    const read = createPlaneReader(budget, clock);
    expect(await read('user', async () => 'row')).toBe('row');
    expect(await read('user', async () => Promise.reject(new Error('db')))).toBe('error');
    expect(
      await read('user', () => {
        throw new Error('sync');
      }),
    ).toBe('error');
    expect(budget.user.count).toBe(0); // a failure that answered is not abandoned
    const hung = manual<string>();
    const late = read('user', hung.read);
    await advance(READ_TIMEOUT_MS - 1);
    hung.pending[0].resolve('too late?');
    expect(await late).toBe('too late?'); // still in time
    const never = read('user', manual<string>().read);
    await advance(READ_TIMEOUT_MS);
    expect(await never).toBe('error');
    expect(budget.user.count).toBe(1);
  });

  it('past the plane deadline it answers error without reading, and no read waits past it', async () => {
    const budget = createReadBudget();
    const start = clock;
    const read = createPlaneReader(budget, start);
    await advance(PASS_DEADLINE_MS - 1_000);
    const cut = read('page', manual<string>().read);
    await advance(1_000); // the deadline, not READ_TIMEOUT_MS
    expect(await cut).toBe('error');
    const m = manual<string>();
    expect(await read('page', m.read)).toBe('error');
    expect(m.calls.n).toBe(0);
  });
});

describe('bounded read: the per-kind circuit breaker', () => {
  it('at the cap, ONE canary is issued; the reads beside it wait and read normally once it answered', async () => {
    const budget = createReadBudget();
    await fillCap(budget, 'session');
    const read = createPlaneReader(budget, clock);
    const canary = manual<string>();
    const others = manual<string>();
    const a = read('session', canary.read);
    const b = read('session', others.read);
    const c = read('session', others.read);
    expect(canary.calls.n).toBe(1);
    expect(others.calls.n).toBe(0); // waiting for the canary, not sent
    canary.pending[0].resolve('alive');
    expect(await a).toBe('alive');
    await jest.advanceTimersByTimeAsync(0);
    expect(budget.session.count).toBe(0); // the table answers: the kind is cleared
    expect(others.calls.n).toBe(2); // now ordinary reads
    others.pending.forEach((p, i) => p.resolve(`row${i}`));
    expect(await Promise.all([b, c])).toEqual(['row0', 'row1']);
  });

  it('a canary that fails (or hangs) answers every waiting and later read of its kind error, without reading', async () => {
    const budget = createReadBudget();
    await fillCap(budget, 'page');
    const read = createPlaneReader(budget, clock);
    const canary = manual<string>();
    const others = manual<string>();
    const a = read('page', canary.read);
    const b = read('page', others.read);
    await advance(READ_TIMEOUT_MS); // the canary hangs
    expect(await a).toBe('error');
    expect(await b).toBe('error');
    expect(await read('page', others.read)).toBe('error');
    expect(others.calls.n).toBe(0);
    expect(budget.page.count).toBe(MAX_ABANDONED_READS + 1); // the canary joined the pile

    const next = createPlaneReader(budget, clock); // the next pass gets its own canary
    const probe = manual<string>();
    const p = next('page', probe.read);
    expect(probe.calls.n).toBe(1);
    probe.pending[0].reject(new Error('refused'));
    expect(await p).toBe('error');
    expect(await next('page', others.read)).toBe('error');
    expect(others.calls.n).toBe(0);
  });

  it('kinds are independent: one capped table never blocks another, and a success clears only its own kind', async () => {
    const budget = createReadBudget();
    await fillCap(budget, 'session');
    const read = createPlaneReader(budget, clock);
    const user = manual<string>();
    const u = read('user', user.read);
    expect(user.calls.n).toBe(1); // not a canary wait: user is not capped
    user.pending[0].resolve('u');
    expect(await u).toBe('u');
    expect(budget.session.count).toBe(MAX_ABANDONED_READS); // a user success never clears session
  });

  it('the generation guard: an old abandoned read that settles after a clear never drives the count below zero', async () => {
    const budget = createReadBudget();
    const hung = await fillCap(budget, 'lineage');
    const read = createPlaneReader(budget, clock);
    const canary = manual<boolean>();
    const c = read('lineage', canary.read);
    canary.pending[0].resolve(true);
    expect(await c).toBe(true);
    expect(budget.lineage).toMatchObject({ count: 0, generation: 1 });
    hung.pending.forEach((p) => p.resolve('late'));
    await jest.advanceTimersByTimeAsync(0);
    expect(budget.lineage.count).toBe(0);
  });

  it('an abandoned read that never settles stops counting after ABANDONED_READ_FORGET_MS', async () => {
    const budget = createReadBudget();
    await fillCap(budget, 'user');
    await advance(ABANDONED_READ_FORGET_MS - 1);
    expect(budget.user.count).toBe(MAX_ABANDONED_READS);
    await advance(1);
    expect(budget.user.count).toBe(0);
    const m = manual<string>();
    const r = createPlaneReader(budget, clock)('user', m.read);
    expect(m.calls.n).toBe(1);
    m.pending[0].resolve('ok');
    expect(await r).toBe('ok');
  });
});
