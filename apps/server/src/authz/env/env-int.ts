import { Logger } from '@nestjs/common';

const logger = new Logger('EnvInt');

/**
 * An integer knob read from `process.env[name]`. Unset or blank is `fallback`. Otherwise only a canonical decimal
 * integer (no sign, leading zero, space, exponent or radix prefix) that is safe and `>= min` is taken; anything else
 * is `fallback` too, so a typo never resizes a limit (`parseInt` reads `6e4` as 6), and logs one
 * `ENV_INT_REJECTED name=<name> fallback=<n>` warn (never the value, which may be a misplaced secret).
 */
export function envInt(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = /^(0|[1-9]\d*)$/.test(raw) ? Number(raw) : NaN;
  if (Number.isSafeInteger(n) && n >= min) return n;
  logger.warn(`ENV_INT_REJECTED name=${name} fallback=${fallback}`);
  return fallback;
}
