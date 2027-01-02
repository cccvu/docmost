import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { appEnhancers } from '../route-guard/app-module-scan';
import { sourceFiles } from '../route-guard/ast-sink-scan';

/**
 * CCC fitness test: a global guard, interceptor or filter runs on every route, anonymous ones included, so a line it
 * writes through a plain Nest `Logger` inside a request carries that request's fields. Every enhancer registered in
 * any `@Module` under src/ therefore logs through `OutOfRequestLogger` (or not at all), or is listed below with the
 * reason its lines need a signed-in (or service-secret) caller. An entry that no longer applies fails too. Only the
 * enhancer's own file is read: a helper it logs through belongs in `OUT_OF_REQUEST_SINKS` (out-of-request-logger.spec.ts).
 */
const SRC = join(__dirname, '..', '..');

const SIGNED_IN_ONLY: Record<string, string> = {
  PrincipalRateLimitInterceptor: 'returns before logging when the request has no signed-in principal',
  RemoteNativeRefusalInterceptor: 'logs only on refused native routes, which sit behind JwtAuthGuard',
  RestrictedCreateInterceptor: 'logs only on the page-create route, which sits behind JwtAuthGuard',
  NativeFormatInterceptor: 'logs only on its native page routes, which sit behind JwtAuthGuard',
  BreadcrumbsRedactionInterceptor: 'logs only on the breadcrumbs routes, which sit behind JwtAuthGuard',
  ExportAdmissionInterceptor: 'logs only on the governed export routes, which sit behind JwtAuthGuard',
  ImportAdmissionInterceptor: 'logs only on the governed import route, which sits behind JwtAuthGuard',
  NarrowingSettleInterceptor:
    'logs only on its narrowing routes, which sit behind JwtAuthGuard or the service-bridge secret guard',
};

/** Whether `source` writes through a plain Nest Logger (an instance or the static methods). */
function usesPlainLogger(source: string): boolean {
  return /\bnew\s+Logger\s*\(/.test(source) || /\bLogger\.(log|warn|error|debug|verbose|fatal)\s*\(/.test(source);
}

const rel = (full: string) => relative(SRC, full).split('\\').join('/');

function scan(): { enhancers: Map<string, string[]>; classFiles: Map<string, string[]> } {
  const enhancers = new Map<string, string[]>();
  const classFiles = new Map<string, string[]>();
  for (const full of sourceFiles(SRC)) {
    const source = readFileSync(full, 'utf8');
    for (const m of source.matchAll(/\bexport\s+(?:abstract\s+)?class\s+(\w+)/g)) {
      classFiles.set(m[1], [...(classFiles.get(m[1]) ?? []), rel(full)]);
    }
    if (!source.includes('APP_')) continue;
    for (const e of appEnhancers(full, source)) {
      enhancers.set(e.useClass, [...(enhancers.get(e.useClass) ?? []), rel(full)]);
    }
  }
  return { enhancers, classFiles };
}

describe('global enhancers log outside the request, unless their lines need sign-in', () => {
  const { enhancers, classFiles } = scan();
  const fileOf = (cls: string) => classFiles.get(cls) ?? [];

  it('scans a meaningful tree', () => {
    expect(enhancers.size).toBeGreaterThanOrEqual(20);
    expect(enhancers.has('ForkOriginCheckGuard')).toBe(true);
    expect(enhancers.has('PgInputErrorFilter')).toBe(true);
  });

  it.each([...enhancers.keys()].sort())('%s resolves to one source file', (cls) => {
    expect(fileOf(cls)).toHaveLength(1);
  });

  it.each([...enhancers.keys()].sort())('%s writes through no plain Logger, or is listed with a reason', (cls) => {
    const [file] = fileOf(cls);
    const plain = usesPlainLogger(readFileSync(join(SRC, file), 'utf8'));
    expect({ cls, plain: plain && !(cls in SIGNED_IN_ONLY) }).toEqual({ cls, plain: false });
  });

  it.each(Object.keys(SIGNED_IN_ONLY))('listed %s is still a global enhancer that uses a plain Logger', (cls) => {
    expect(enhancers.has(cls)).toBe(true);
    const [file] = fileOf(cls);
    expect(usesPlainLogger(readFileSync(join(SRC, file), 'utf8'))).toBe(true);
  });
});

describe('the scan sees the shapes it relies on (self-test)', () => {
  it.each([
    ['an instance', 'private readonly log = new Logger(X.name);'],
    ['a static call', "Logger.warn('line');"],
  ])('usesPlainLogger flags %s', (_l, src) => {
    expect(usesPlainLogger(src)).toBe(true);
  });

  it.each([
    ['an OutOfRequestLogger', "private readonly log = new OutOfRequestLogger('X');"],
    ['an instance method call', "this.logger.warn('line');"],
  ])('usesPlainLogger passes %s', (_l, src) => {
    expect(usesPlainLogger(src)).toBe(false);
  });

  it('appEnhancers reads every token, identifier or string, and nothing outside providers', () => {
    const src = `@Module({ providers: [
      { provide: APP_GUARD, useClass: G }, { provide: 'APP_INTERCEPTOR', useClass: I },
      { provide: APP_FILTER, useClass: F }, { provide: OTHER, useClass: O }, S,
    ], exports: [{ provide: APP_GUARD, useClass: E }] })
    export class M {}`;
    expect(appEnhancers('m.ts', src)).toEqual([
      { token: 'APP_GUARD', useClass: 'G' },
      { token: 'APP_INTERCEPTOR', useClass: 'I' },
      { token: 'APP_FILTER', useClass: 'F' },
    ]);
  });
});
