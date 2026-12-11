import { BadRequestException } from '@nestjs/common';
import { isIsoInstant, timestamptz } from './iso-instant';

describe('timestamptz / isIsoInstant', () => {
  it('casts a valid instant and refuses a lenient-but-Postgres-invalid one, naming the field', () => {
    expect(() => timestamptz('since', '2026-01-01T00:00:00Z')).not.toThrow();
    expect(() => timestamptz('since', '2026')).toThrow(new BadRequestException('since must be an ISO-8601 timestamp'));
    expect(() => timestamptz('since', 42 as unknown as string)).toThrow(BadRequestException);
    expect(isIsoInstant('2026-13-40')).toBe(false);
  });

  // Date.parse rolls each of these over to another date; Postgres refuses them at the cast.
  it.each(['2026-02-30', '2026-02-31T00:00:00Z', '2026-04-31', '2026-00-10', '2026-01-00', '2025-02-29T12:00:00+01:00', '0000-01-01'])(
    'refuses the calendar-invalid %s (a 400, never a 500 at the cast)',
    (s) => {
      expect(isIsoInstant(s)).toBe(false);
      expect(() => timestamptz('since', s)).toThrow(BadRequestException);
    },
  );

  it.each(['2028-02-29', '2026-12-31T23:59:59.999Z', '2026-01-01 12:34:56+05:30', '0050-06-15'])(
    'accepts the real date %s',
    (s) => expect(isIsoInstant(s)).toBe(true),
  );

  it('refuses an out-of-range time of day', () => {
    expect(isIsoInstant('2026-01-01T25:00:00Z')).toBe(false);
  });
});
