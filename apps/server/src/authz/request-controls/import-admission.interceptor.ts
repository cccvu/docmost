import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Observable, catchError, defer, finalize, throwError } from 'rxjs';
import { ImportQueueLimitException } from '../../editor-compat/import/import-admission';

/**
 * CCC request control — NOT upstream Docmost code (wiki-v2 #1035).
 *
 * Admission for the zip import upload, `ImportController.importZip`, which streams an archive of up to
 * `FILE_IMPORT_SIZE_LIMIT` into storage (the S3 upload buffers about 20 MB of it at a time). At most ONE such upload per
 * principal and FOUR per process run at once, decided before the handler runs, so a refused request reads no body byte:
 *   - the principal's second concurrent upload answers 429 `import_in_progress` with `Retry-After`: the same answer,
 *     status and code as importZip's own per-user queue limit (editor-compat/import/import-admission.ts), because it is
 *     the same rule (one import at a time per user) seen while the first import is still uploading rather than queued.
 *     It is the caller's own limit, so 429, where the export admission's 503 covers both scopes (an export is never
 *     queued, so it has no per-user rule to match);
 *   - the fifth concurrent upload in the process answers 503 `engine_busy` with `Retry-After`, as the export admission
 *     does: the server is busy, not the caller over a limit.
 * The per-principal slot also makes importZip's queue pre-check race-free within one process: the slot is held until
 * the handler has finished, which is after the task row is inserted.
 *
 * A slot is released when the handler has finished (resolved or thrown): it does not use `@Res()`, so its end is the
 * end of the upload. A client that goes away mid-upload ends the stream, which ends the handler. Release is idempotent.
 *
 * The 429 the handler raises from the queue limit carries its own `Retry-After` from here (the engine-wide
 * RetryAfterFilter only covers 503s and the converter budget's 429).
 *
 * Keyed on the VERIFIED principal (`req.user`, set by the route's JwtAuthGuard; interceptors run after guards), like
 * the export admission. Applies in both AUTHZ_MODEs: it bounds resources, not access. Registered from AuthzModule
 * (ImportAdmissionModule), so it runs inside AppModule's access-audit interceptor, which records the refusal.
 */
export const IMPORT_ADMISSION = Object.freeze({ perPrincipal: 1, global: 4, retryAfterSeconds: 30 });

export const GOVERNED_IMPORT_ROUTES = Object.freeze(['ImportController.importZip']);

export class ImportBusyException extends ServiceUnavailableException {
  constructor() {
    super({
      message: `The server is already receiving ${IMPORT_ADMISSION.global} imports, the most it takes at once. Try again shortly.`,
      code: 'engine_busy',
    });
  }
}

@Injectable()
export class ImportAdmissionInterceptor implements NestInterceptor {
  private readonly log = new Logger('ImportAdmission');
  private active = 0;
  private readonly principals = new Map<string, number>();

  /** Uploads currently admitted (for tests and diagnostics). */
  get inFlight(): number {
    return this.active;
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const route = `${context.getClass().name}.${context.getHandler().name}`;
    if (!GOVERNED_IMPORT_ROUTES.includes(route)) return next.handle();

    const req = context.switchToHttp().getRequest<FastifyRequest & { user?: { user?: { id?: string } } }>();
    const res = context.switchToHttp().getResponse<FastifyReply>();
    // The governed route sits behind JwtAuthGuard, so a principal is always set here; if one ever is not, all such
    // callers share one key (fail closed: they never bypass the per-principal limit).
    const principal = req.user?.user?.id ?? 'anonymous';

    const refusal =
      (this.principals.get(principal) ?? 0) >= IMPORT_ADMISSION.perPrincipal
        ? new ImportQueueLimitException('user')
        : this.active >= IMPORT_ADMISSION.global
          ? new ImportBusyException()
          : null;
    if (refusal) {
      const scope = refusal instanceof ImportQueueLimitException ? 'principal' : 'global';
      this.log.warn(
        `IMPORT_BUSY scope=${scope} route=${route} principal=${principal} inFlight=${this.active}: refused before the upload`,
      );
      setRetryAfter(
        res,
        refusal instanceof ImportQueueLimitException ? refusal.retryAfterSeconds : IMPORT_ADMISSION.retryAfterSeconds,
      );
      // Through the pipe, so the outer access-audit interceptor records the refusal (reject before the handler).
      return throwError(() => refusal);
    }

    const release = this.admit(principal);
    return defer(() => next.handle()).pipe(
      catchError((err: unknown) => {
        if (err instanceof ImportQueueLimitException) setRetryAfter(res, err.retryAfterSeconds);
        return throwError(() => err);
      }),
      finalize(release),
    );
  }

  private admit(principal: string): () => void {
    this.active++;
    this.principals.set(principal, (this.principals.get(principal) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return; // idempotent: a double release must never free a slot someone else holds
      released = true;
      this.active--;
      const n = (this.principals.get(principal) ?? 1) - 1;
      if (n <= 0) this.principals.delete(principal);
      else this.principals.set(principal, n);
    };
  }
}

function setRetryAfter(res: FastifyReply | undefined, seconds: number): void {
  if (typeof res?.header === 'function') res.header('Retry-After', String(seconds));
}
