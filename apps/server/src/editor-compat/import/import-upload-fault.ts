import { BadRequestException } from '@nestjs/common';
import type { Readable } from 'stream';

/**
 * CCC integration — NOT upstream Docmost code. Called from `ImportService.importZip` (seam §147).
 *
 * A zip import whose body ends inside the file part (no closing boundary, or the request closed early) is the
 * client's fault: the route answers 400 and keeps nothing, as `files/upload` does. It used to answer 500.
 *
 * The parser's fault is recognized NARROWLY, by the multipart parser's own errors on the file stream:
 *   - busboy's "Unexpected end of multipart data";
 *   - a `@fastify/multipart` error (`FST_*` code) with status 400, e.g. `FST_MP_PREMATURE_CLOSE`.
 * Never from a merely errored or destroyed source: the upload pipeline (`createByteCountingStream`) destroys the
 * source with the failing error whichever side failed, so a storage write error or an aborted S3 upload also leaves
 * the source errored, and those must stay server failures (5xx).
 */
export function isMultipartClientFault(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { message?: unknown; code?: unknown; statusCode?: unknown };
  if (e.message === 'Unexpected end of multipart data') return true;
  return e.statusCode === 400 && typeof e.code === 'string' && e.code.startsWith('FST_');
}

/** The 400 for a body that ended before its file part was complete. Fixed text. */
export function uploadEndedEarly(): BadRequestException {
  return new BadRequestException('The upload ended before the file was complete.');
}

/** True when the parser has already failed the file stream with a client fault (nothing consumed it yet). */
export function uploadSourceEndedEarly(file: Readable): boolean {
  return isMultipartClientFault((file as Readable & { errored?: unknown }).errored);
}
