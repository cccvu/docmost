import { Injectable, Logger, Module, OnModuleInit } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { OutOfRequestLogger } from './out-of-request-logger';

/**
 * Points Nest's `ExceptionsHandler` log (the static `BaseExceptionFilter.logger`, read each time an unknown error is
 * handled) at an {@link OutOfRequestLogger}, so a client that can make a route throw cannot put its own request fields
 * on the line. Fails boot if that static is not where this expects it: a Nest upgrade that moves it must be noticed.
 */
export function rebindExceptionsHandlerLogger(): void {
  const statics = BaseExceptionFilter as unknown as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(BaseExceptionFilter, 'logger') || !(statics.logger instanceof Logger)) {
    throw new Error('BaseExceptionFilter.logger is not a Nest Logger: cannot move the ExceptionsHandler log out of the request');
  }
  statics.logger = new OutOfRequestLogger('ExceptionsHandler');
}

@Injectable()
export class OutOfRequestExceptionsLog implements OnModuleInit {
  onModuleInit(): void {
    rebindExceptionsHandlerLogger();
  }
}

@Module({ providers: [OutOfRequestExceptionsLog] })
export class OutOfRequestLogModule {}
