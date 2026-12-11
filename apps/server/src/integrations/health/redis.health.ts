import {
  HealthIndicatorResult,
  HealthIndicatorService,
} from '@nestjs/terminus';
import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '@nestjs-labs/nestjs-ioredis';

// CCC (UPSTREAM_MODIFICATIONS.md §355, wiki-v2 #724): the probe pings the app's shared client instead of opening a
// client per call, so a failed probe leaves no client behind; while that client is not ready it answers down at
// once, and a ping that gets no reply is down after this bound.
const PING_TIMEOUT_MS = 2000;

@Injectable()
export class RedisHealthIndicator {
  private readonly logger = new Logger(RedisHealthIndicator.name);

  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly redisService: RedisService,
  ) {}

  async pingCheck(key: string): Promise<HealthIndicatorResult> {
    const indicator = this.healthIndicatorService.check(key);
    const redis = this.redisService.getOrThrow();

    if (redis.status !== 'ready') {
      this.logger.warn(`redis client is ${redis.status}`);
      return indicator.down(`${key} is not available`);
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        redis.ping(),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`no PING reply in ${PING_TIMEOUT_MS} ms`)),
            PING_TIMEOUT_MS,
          );
        }),
      ]);
      return indicator.up();
    } catch (e) {
      this.logger.error(e);
      return indicator.down(`${key} is not available`);
    } finally {
      clearTimeout(timer);
    }
  }
}
