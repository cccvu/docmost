/**
 * wiki-v2 issue 1105 — the import exit policy on its own (strikes, the exit cooldown, the import breaker's fence),
 * against an injected clock and no child process. The pool's wiring of it is content-parse.child-process.spec.ts.
 */
import { Logger } from '@nestjs/common';
import { ImportExitPolicy, type ImportExitLimits } from './import-exit-policy';

const LIMITS: ImportExitLimits = {
  exitCooldownMs: 60_000,
  exitStrikes: 3,
  importBreakerPrincipals: 2,
  importBreakerWindowMs: 10_000,
};

let warn: string[];
let error: string[];
beforeEach(() => {
  warn = [];
  error = [];
  jest.spyOn(Logger.prototype, 'warn').mockImplementation((m: unknown) => void warn.push(String(m)));
  jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => void error.push(String(m)));
});
afterEach(() => jest.restoreAllMocks());

const make = (limits: Partial<ImportExitLimits> = {}, exitsMax?: number) => {
  const clock = { t: 1_000 };
  const policy = new ImportExitPolicy({ ...LIMITS, ...limits }, { now: () => clock.t, exitsMax });
  return { policy, clock };
};
const fenced = () => warn.filter((l) => l.startsWith('CONVERTER_IMPORT_BREAKER_OPEN')).map((l) => /principal=(\S+)/.exec(l)?.[1]);

describe('ImportExitPolicy', () => {
  it('the K-th strike within the window starts the cooldown; it runs on the injected clock', () => {
    const { policy, clock } = make({ importBreakerPrincipals: 100 });
    policy.attribute('user:A', 'to-json', 'exit', false);
    policy.attribute('user:A', 'to-json', 'memory', false);
    expect(policy.strikesOf('user:A')).toBe(2);
    expect(policy.cooldownLeft('user:A')).toBe(0);
    policy.attribute('user:A', 'to-json', 'deadline', true);
    expect(policy.cooldownLeft('user:A')).toBe(60_000);
    expect(policy.strikesOf('user:A')).toBe(0); // spent by the cooldown
    clock.t += 59_999;
    expect(policy.cooldownLeft('user:A')).toBe(1);
    clock.t += 1;
    expect(policy.cooldownLeft('user:A')).toBe(0);
    const charged = warn.map((l) => /strikes=(\S+) cooldownMs=(\d+)(.*) importPrincipals/.exec(l));
    expect(charged.map((m) => m && `${m[1]} ${m[2]}${m[3]}`)).toEqual([
      '1/3 0',
      '2/3 0',
      '3/3 60000 batch=stopped',
    ]);
  });

  it('strikes older than the window fall away', () => {
    const { policy, clock } = make({ importBreakerPrincipals: 100, exitStrikes: 2 });
    policy.attribute('user:A', 'to-json', 'exit', false);
    clock.t += 60_000;
    policy.attribute('user:A', 'to-json', 'exit', false);
    expect(policy.strikesOf('user:A')).toBe(1);
    expect(policy.cooldownLeft('user:A')).toBe(0);
  });

  it('the trip fences every principal in the window; while tripped each exit fences its own principal; once clear, a strike again', () => {
    const { policy, clock } = make();
    policy.attribute('user:A', 'to-json', 'exit', false);
    expect(policy.breakerWaitMs()).toBe(0);
    expect(fenced()).toEqual([]);
    clock.t += 1_000;
    policy.attribute('user:B', 'to-json', 'exit', false); // the second principal trips it
    expect(error).toEqual([expect.stringMatching(/^CONVERTER_IMPORT_BREAKER_TRIPPED principals=2 windowMs=10000:/)]);
    expect(fenced()).toEqual(['user:A', 'user:B']);
    expect(policy.breakerWaitMs()).toBe(9_000); // until A, the N-th most recent, leaves the window
    policy.attribute('user:C', 'to-json', 'exit', false);
    expect(fenced()).toEqual(['user:A', 'user:B', 'user:C']);
    expect(policy.cooldownLeft('user:C')).toBe(60_000);
    expect(error).toHaveLength(1); // tripped once
    clock.t += 20_000;
    expect(policy.breakerWaitMs()).toBe(0);
    policy.attribute('user:D', 'to-json', 'exit', false);
    expect(policy.cooldownLeft('user:D')).toBe(0);
    expect(policy.strikesOf('user:D')).toBe(1);
    expect(policy.cooldownLeft('user:A')).toBeGreaterThan(0); // the fence outlived the breaker
  });

  it('wiki-v2 issue 1105: the remembered principals are bounded, the oldest exit evicted first', () => {
    const { policy, clock } = make({ importBreakerPrincipals: 2 }, 3);
    for (const p of ['user:P1', 'user:P2', 'user:P3', 'user:P4']) {
      policy.attribute(p, 'to-json', 'exit', false);
      clock.t += 10;
    }
    expect(policy.breakerPrincipals()).toEqual(['user:P2', 'user:P3', 'user:P4']);
    policy.attribute('user:P2', 'to-json', 'exit', false); // a repeat moves to the newest end
    clock.t += 10;
    policy.attribute('user:P5', 'to-json', 'exit', false);
    expect(policy.breakerPrincipals()).toEqual(['user:P4', 'user:P2', 'user:P5']);
    // never below what the breaker reads
    const { policy: tight } = make({ importBreakerPrincipals: 2 }, 1);
    tight.attribute('user:Q1', 'to-json', 'exit', false);
    tight.attribute('user:Q2', 'to-json', 'exit', false);
    expect(tight.breakerPrincipals()).toEqual(['user:Q1', 'user:Q2']);
    expect(tight.breakerWaitMs()).toBeGreaterThan(0);
  });

  it('`background` counts toward the trip but is never struck or fenced (the pool also refuses its import work)', () => {
    const { policy } = make({ exitStrikes: 1 });
    policy.attribute('background', 'to-json', 'exit', false);
    policy.attribute('user:A', 'to-json', 'exit', false);
    expect(policy.breakerWaitMs()).toBeGreaterThan(0);
    policy.attribute('background', 'to-json', 'exit', false);
    expect(policy.cooldownLeft('background')).toBe(0);
    expect(policy.strikesOf('background')).toBe(0);
    expect(fenced()).toEqual(['user:A']);
  });

  it('with no cooldown configured nothing is struck or fenced', () => {
    const { policy } = make({ exitCooldownMs: 0, exitStrikes: 1 });
    policy.attribute('user:A', 'to-json', 'exit', false);
    policy.attribute('user:B', 'to-json', 'exit', false);
    expect(policy.cooldownLeft('user:A')).toBe(0);
    expect(fenced()).toEqual([]);
  });
});
