import { FailureEpisodeLog } from './failure-episode-log';

/** wiki-v2 #1285: the rate-limited failure log — NOT upstream Docmost code. */
describe('FailureEpisodeLog: at most one line per interval, the last line is the current state', () => {
  const lines = {
    failing: (detail: string) => `failing: ${detail}`,
    recovered: (n: number, sec: number) => `recovered: ${n} over ${sec}s`,
  };
  let log: { warn: jest.Mock; log: jest.Mock };
  let episodes: FailureEpisodeLog;
  beforeEach(() => {
    jest.useFakeTimers();
    log = { warn: jest.fn(), log: jest.fn() };
    episodes = new FailureEpisodeLog(log, lines, 10_000);
  });
  afterEach(() => jest.useRealTimers());

  it('a flapping Redis writes one line per interval, never one per hit, and ends on the current state', () => {
    for (let i = 0; i < 100; i += 1) {
      episodes.failed(new Error('Command timed out'));
      jest.advanceTimersByTime(25);
      episodes.answered();
      jest.advanceTimersByTime(25);
    }
    // 5 s of flapping: the first failure is written; every later change waits for the interval.
    expect(log.warn.mock.calls).toEqual([['failing: Error: Command timed out']]);
    expect(log.log).not.toHaveBeenCalled();

    jest.advanceTimersByTime(5_000); // the interval ends while answering: the recovery is written, with every failure
    expect(log.log.mock.calls).toEqual([['recovered: 100 over 5s']]); // first failure to last recovery
    jest.advanceTimersByTime(60_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.log).toHaveBeenCalledTimes(1);
  });

  it('a failure that outlasts the interval after a recovery line is written when the interval ends, not before', () => {
    episodes.failed(new Error('down'));
    jest.advanceTimersByTime(10_000);
    episodes.answered();
    expect(log.log.mock.calls).toEqual([['recovered: 1 over 10s']]);
    jest.advanceTimersByTime(1_000);
    episodes.failed(new Error('down again'));
    jest.advanceTimersByTime(8_999);
    expect(log.warn.mock.calls).toEqual([['failing: Error: down']]);
    jest.advanceTimersByTime(1);
    expect(log.warn.mock.calls).toEqual([['failing: Error: down'], ['failing: Error: down again']]);
  });

  it('a change undone inside the interval is never written', () => {
    episodes.failed(new Error('down'));
    jest.advanceTimersByTime(1_000);
    episodes.answered();
    jest.advanceTimersByTime(1_000);
    episodes.failed(new Error('down again'));
    jest.advanceTimersByTime(60_000);
    expect(log.warn.mock.calls).toEqual([['failing: Error: down']]);
    expect(log.log).not.toHaveBeenCalled();
  });

  it('an unwritten blip starts no episode: a later outage counts and times only itself', () => {
    episodes.failed(new Error('down'));
    jest.advanceTimersByTime(2_000);
    episodes.answered();
    jest.advanceTimersByTime(10_000);
    expect(log.log.mock.calls).toEqual([['recovered: 1 over 2s']]);
    // A blip inside the interval after that line: never written.
    episodes.failed(new Error('blip'));
    episodes.failed(new Error('blip'));
    episodes.answered();
    jest.advanceTimersByTime(3_600_000);
    expect(log.warn).toHaveBeenCalledTimes(1);
    // An hour later, a 3 s outage of 4 failures.
    for (let i = 0; i < 4; i += 1) {
      episodes.failed(new Error('down'));
      jest.advanceTimersByTime(750);
    }
    episodes.answered();
    jest.advanceTimersByTime(10_000);
    expect(log.log.mock.calls[1]).toEqual(['recovered: 4 over 3s']);
  });
});
