import { AsyncResource } from 'node:async_hooks';
import { Logger } from '@nestjs/common';

/**
 * A Nest `Logger` that writes every line in the context this module was loaded in (boot), not the caller's: the
 * per-request logger would attach the caller's URL and user agent, and lines a client can trigger should not carry
 * that client's request fields. Import this module statically; loading it inside a request would capture that request.
 */
const bootScope = new AsyncResource('OutOfRequestLogger');

export class OutOfRequestLogger extends Logger {
  log(message: any, ...optionalParams: any[]): void {
    bootScope.runInAsyncScope(() => super.log(message, ...optionalParams));
  }

  warn(message: any, ...optionalParams: any[]): void {
    bootScope.runInAsyncScope(() => super.warn(message, ...optionalParams));
  }

  error(message: any, ...optionalParams: any[]): void {
    bootScope.runInAsyncScope(() => super.error(message, ...optionalParams));
  }

  debug(message: any, ...optionalParams: any[]): void {
    bootScope.runInAsyncScope(() => super.debug(message, ...optionalParams));
  }

  verbose(message: any, ...optionalParams: any[]): void {
    bootScope.runInAsyncScope(() => super.verbose(message, ...optionalParams));
  }

  fatal(message: any, ...optionalParams: any[]): void {
    bootScope.runInAsyncScope(() => super.fatal(message, ...optionalParams));
  }
}
