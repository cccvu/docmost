import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { storage, Store } from 'nestjs-pino/storage';
import { AuthzModule } from '../authz.module';
import { OutOfRequestLogModule, rebindExceptionsHandlerLogger } from './out-of-request-log.module';
import { OutOfRequestLogger } from './out-of-request-logger';

/**
 * CCC unit test: an OutOfRequestLogger writes every level outside the request logging context it is called in (and
 * constructed in); the ExceptionsHandler rebind refuses a BaseExceptionFilter without the static it replaces; and the
 * sinks that lines a client can trigger go through stay on it.
 */
const METHODS = ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const;

/** Sinks whose lines an anonymous caller can trigger at will (paths relative to src/). */
const OUT_OF_REQUEST_SINKS = [
  'authz/origin-check/origin-check-log.ts',
  'authz/route-guard/public-surface-throttler.guard.ts',
  'authz/redis/throttle-storage.ts',
  'authz/request-controls/storable-text.interceptor.ts',
  'authz/request-controls/pg-input-error.filter.ts',
  'authz/search/pdp-search.service.ts',
  'service-bridge/service-auth.guard.ts',
];
const SRC = join(__dirname, '..', '..');

describe('OutOfRequestLogger', () => {
  const requestStore = new Store({ request: true } as never);
  let seen: Record<string, unknown[]>;

  beforeEach(() => {
    seen = {};
    for (const m of METHODS) {
      seen[m] = [];
      jest.spyOn(Logger.prototype, m).mockImplementation(() => void seen[m].push(storage.getStore()));
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it.each(METHODS)('%s: a plain Logger writes inside the request store, an OutOfRequestLogger outside it', (m) => {
    const plain = new Logger('Probe');
    const outside = new OutOfRequestLogger('Probe');
    storage.run(requestStore, () => {
      plain[m]('line');
      outside[m]('line');
    });
    expect(seen[m]).toEqual([requestStore, undefined]);
  });

  it.each(METHODS)('%s: an instance constructed inside a request still writes outside it', (m) => {
    storage.run(requestStore, () => new OutOfRequestLogger('Probe')[m]('line'));
    expect(seen[m]).toEqual([undefined]);
  });

  it.each(METHODS)('%s: passes the message and its parameters through unchanged', (m) => {
    const stack = new Error('probe').stack;
    new OutOfRequestLogger('Probe')[m]('line', { a: 1 }, stack, 'Ctx');
    expect(Logger.prototype[m]).toHaveBeenCalledWith('line', { a: 1 }, stack, 'Ctx');
  });
});

describe('rebindExceptionsHandlerLogger', () => {
  const statics = BaseExceptionFilter as unknown as Record<string, unknown>;
  const nestDefault = statics.logger;
  afterEach(() => {
    statics.logger = nestDefault;
  });

  it('replaces the handler log with an OutOfRequestLogger', () => {
    rebindExceptionsHandlerLogger();
    expect(statics.logger).toBeInstanceOf(OutOfRequestLogger);
    expect((statics.logger as { context?: string }).context).toBe('ExceptionsHandler');
  });

  it('OutOfRequestLogModule does it at init', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [OutOfRequestLogModule] }).compile();
    await moduleRef.init();
    expect(statics.logger).toBeInstanceOf(OutOfRequestLogger);
    await moduleRef.close();
  });

  it('throws when BaseExceptionFilter has no own `logger` (and init fails)', async () => {
    delete statics.logger;
    expect(() => rebindExceptionsHandlerLogger()).toThrow(/BaseExceptionFilter\.logger/);
    expect(Object.prototype.hasOwnProperty.call(BaseExceptionFilter, 'logger')).toBe(false);
    const moduleRef = await Test.createTestingModule({ imports: [OutOfRequestLogModule] }).compile();
    await expect(moduleRef.init()).rejects.toThrow(/BaseExceptionFilter\.logger/);
  });

  it('throws when the Logger is only inherited, not BaseExceptionFilter own static', () => {
    const proto = Object.getPrototypeOf(BaseExceptionFilter);
    delete statics.logger;
    Object.setPrototypeOf(BaseExceptionFilter, Object.assign(Object.create(proto), { logger: nestDefault }));
    try {
      expect(statics.logger).toBe(nestDefault);
      expect(() => rebindExceptionsHandlerLogger()).toThrow(/BaseExceptionFilter\.logger/);
    } finally {
      Object.setPrototypeOf(BaseExceptionFilter, proto);
    }
  });

  it('throws when `logger` is not a Nest Logger', () => {
    const impostor = { error: () => undefined };
    statics.logger = impostor;
    expect(() => rebindExceptionsHandlerLogger()).toThrow(/BaseExceptionFilter\.logger/);
    expect(statics.logger).toBe(impostor);
  });
});

describe('out-of-request sinks (source pin)', () => {
  it.each(OUT_OF_REQUEST_SINKS)('%s constructs no plain Logger and uses OutOfRequestLogger', (file) => {
    const source = readFileSync(join(SRC, file), 'utf8');
    expect(source).not.toMatch(/\bnew\s+Logger\s*\(/);
    expect(source).not.toMatch(/\bLogger\.(log|warn|error|debug|verbose|fatal)\s*\(/);
    expect(source).toMatch(/\bnew\s+OutOfRequestLogger\s*\(/);
  });

  it('AuthzModule imports OutOfRequestLogModule', () => {
    expect(Reflect.getMetadata('imports', AuthzModule) as unknown[]).toContain(OutOfRequestLogModule);
  });
});
