import { Logger } from '@nestjs/common';
import { envInt } from './env-int';

describe('envInt', () => {
  const NAME = 'CCC_ENV_INT_SPEC_KNOB';
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    delete process.env[NAME];
    jest.restoreAllMocks();
  });

  const read = (raw: string | undefined, fallback = 7, min?: number): number => {
    if (raw === undefined) delete process.env[NAME];
    else process.env[NAME] = raw;
    return envInt(NAME, fallback, min);
  };
  const lines = (): string[] => warn.mock.calls.map((c) => String(c[0]));

  it.each([undefined, '', '   '])('unset or blank (%j) is the fallback, silently', (raw) => {
    expect(read(raw)).toBe(7);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['1', 1],
    ['120', 120],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
  ])('takes the canonical decimal %j, silently', (raw, n) => {
    expect(read(raw)).toBe(n);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    '0',
    '-5',
    '+5',
    '007',
    '1.5',
    '6e4',
    '1e20',
    '0x10',
    '0b11',
    '7_200_000',
    ' 120',
    ' 120 ',
    '120\n',
    '12abc',
    'abc',
    'Infinity',
    '9007199254740992',
    '100000000000000000000',
  ])('%j is not a canonical integer >= 1: the fallback stands and one warn names the variable', (raw) => {
    expect(read(raw)).toBe(7);
    expect(lines()).toEqual([`ENV_INT_REJECTED name=${NAME} fallback=7`]);
  });

  it('never logs the rejected value', () => {
    expect(read('s3cr3t-6e4')).toBe(7);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).not.toContain('s3cr3t');
  });

  it('min moves the lower bound, in both directions', () => {
    expect(read('0', 7, 0)).toBe(0);
    expect(read('5', 7, 5)).toBe(5);
    expect(warn).not.toHaveBeenCalled();
    expect(read('4', 7, 5)).toBe(7);
    expect(lines()).toEqual([`ENV_INT_REJECTED name=${NAME} fallback=7`]);
  });
});
