/**
 * An integer knob from an environment variable's raw value. Unset or blank is `fallback`. Otherwise only a canonical
 * decimal integer (no sign, leading zero, space, exponent or radix prefix) that is safe and `>= min` is taken;
 * anything else is `fallback` too, so a typo can never silently resize a limit (`parseInt` reads `6e4` as 6).
 */
export function envInt(
  raw: string | undefined,
  fallback: number,
  min = 1,
): number {
  if (raw === undefined || !/^(0|[1-9]\d*)$/.test(raw)) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min ? n : fallback;
}
