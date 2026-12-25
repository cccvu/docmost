/**
 * CCC fork integration — NOT upstream Docmost code (wiki-v2 #1285).
 */
import type { Logger } from '@nestjs/common';
import { describeRedisError, REDIS_ERROR_LOG_INTERVAL_MS } from './redis-client-hardening';

/**
 * The failure log of one Redis caller: a line when its state changes (failing / answering), at most one line per
 * interval. A change inside the interval is written when the interval ends, if it still holds, so a Redis that flaps
 * never writes a line per hit and the last line always tells the current state. The recovery line counts the failures
 * of the logged episode and its length, from its first failure to its last recovery; a failure that ends inside the
 * interval after a recovery line is never written and starts no episode.
 */
export class FailureEpisodeLog {
  private failing = false;
  private loggedFailing = false;
  private lastLineAt = Number.NEGATIVE_INFINITY;
  private failures = 0;
  private startedAt = 0;
  private recoveredAt = 0;
  private detail = '';
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly logger: Pick<Logger, 'warn' | 'log'>,
    private readonly lines: {
      failing: (detail: string) => string;
      recovered: (failures: number, seconds: number) => string;
    },
    private readonly intervalMs = REDIS_ERROR_LOG_INTERVAL_MS,
  ) {}

  failed(cause: unknown): void {
    if (!this.failing) {
      this.failing = true;
      this.detail = describeRedisError(cause);
      if (!this.loggedFailing) {
        this.failures = 0;
        this.startedAt = performance.now();
      }
    }
    this.failures += 1;
    this.sync();
  }

  answered(): void {
    if (!this.failing) return;
    this.failing = false;
    this.recoveredAt = performance.now();
    this.sync();
  }

  private sync(): void {
    if (this.failing === this.loggedFailing || this.timer) return;
    const wait = this.lastLineAt + this.intervalMs - performance.now();
    if (wait > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.sync();
      }, wait);
      this.timer.unref?.();
      return;
    }
    this.lastLineAt = performance.now();
    this.loggedFailing = this.failing;
    if (this.failing) {
      this.logger.warn(this.lines.failing(this.detail));
      return;
    }
    const seconds = Math.round((this.recoveredAt - this.startedAt) / 100) / 10;
    this.logger.log(this.lines.recovered(this.failures, seconds));
  }
}
