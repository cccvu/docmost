import { Injectable } from '@nestjs/common';
import {
  RedisModuleOptions,
  RedisOptionsFactory,
} from '@nestjs-labs/nestjs-ioredis';
import { parseRedisUrl } from '../../common/helpers';
import { EnvironmentService } from '../environment/environment.service';
// CCC seam §116 (wiki-v2 #724): connect timeout, reconnect policy and the rate-limited error log.
import {
  harden,
  REDIS_CLIENT_HARDENING,
} from '../../authz/redis/redis-client-hardening';

@Injectable()
export class RedisConfigService implements RedisOptionsFactory {
  constructor(private readonly environmentService: EnvironmentService) {}
  createRedisOptions(): RedisModuleOptions {
    const redisConfig = parseRedisUrl(this.environmentService.getRedisUrl());
    return {
      readyLog: true,
      errorLog: false, // CCC #724: harden() logs errors, rate-limited (the library logs every failed attempt)
      config: {
        ...REDIS_CLIENT_HARDENING,
        host: redisConfig.host,
        port: redisConfig.port,
        password: redisConfig.password,
        db: redisConfig.db,
        family: redisConfig.family,
        tls: redisConfig.tls, // #267: TLS for a rediss:// URL (undefined otherwise)
        created: (client) => harden(client, 'app'),
      },
    };
  }
}
