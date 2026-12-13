import { IoAdapter } from '@nestjs/platform-socket.io';
import { ServerOptions } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis, { RedisOptions } from 'ioredis';
import { parseRedisUrl, RedisConfig } from '../../common/helpers';
// CCC seam §354 (wiki-v2 #724): connect timeout, reconnect policy and the rate-limited error log.
import {
  harden,
  REDIS_CLIENT_HARDENING,
} from '../../authz/redis/redis-client-hardening';

export class WsRedisIoAdapter extends IoAdapter {
  private adapterConstructor: ReturnType<typeof createAdapter>;
  private redisConfig: RedisConfig;

  async connectToRedis(): Promise<void> {
    this.redisConfig = parseRedisUrl(process.env.REDIS_URL);

    const options: RedisOptions = {
      family: this.redisConfig.family,
      ...REDIS_CLIENT_HARDENING,
    };

    const pubClient = harden(
      new Redis(process.env.REDIS_URL, options),
      'socket.io-pub',
    );
    const subClient = harden(
      new Redis(process.env.REDIS_URL, options),
      'socket.io-sub',
    );

    this.adapterConstructor = createAdapter(pubClient, subClient);
  }

  createIOServer(port: number, options?: ServerOptions): any {
    const server = super.createIOServer(port, options);
    server.adapter(this.adapterConstructor);
    return server;
  }
}
