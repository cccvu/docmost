import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { EnvironmentService } from '../environment/environment.service';
import { EnvironmentModule } from '../environment/environment.module';
import { parseRedisUrl } from '../../common/helpers';
import { AUTH_THROTTLER, AI_CHAT_THROTTLER } from './throttler-names';
import Redis from 'ioredis';
// CCC seam §118 (wiki-v2 #724): connect timeout, reconnect policy and the rate-limited error log.
import {
  harden,
  REDIS_CLIENT_HARDENING,
} from '../../authz/redis/redis-client-hardening';
// CCC seam §118 (wiki-v2 #1285): command/socket timeouts, no offline queue, an in-flight cap, 503 on failure.
import { THROTTLE_REDIS_BOUNDS, throttleStorage } from '../../authz/redis/throttle-storage';

@Module({
  imports: [
    ThrottlerModule.forRootAsync({
      imports: [EnvironmentModule],
      useFactory: (environmentService: EnvironmentService) => {
        const redisConfig = parseRedisUrl(environmentService.getRedisUrl());

        return {
          throttlers: [
            { name: AUTH_THROTTLER, ttl: 60_000, limit: 10 },
            { name: AI_CHAT_THROTTLER, ttl: 60_000, limit: 25 },
          ],
          errorMessage: 'Too many requests',
          storage: throttleStorage(
            harden(
              new Redis({
                host: redisConfig.host,
                port: redisConfig.port,
                password: redisConfig.password,
                db: redisConfig.db,
                family: redisConfig.family,
                tls: redisConfig.tls, // #267: TLS for a rediss:// URL (undefined otherwise)
                keyPrefix: 'throttle:',
                ...THROTTLE_REDIS_BOUNDS,
                ...REDIS_CLIENT_HARDENING,
              }),
              'throttle',
            ),
          ),
        };
      },
      inject: [EnvironmentService],
    }),
  ],
})
export class ThrottleModule {}
