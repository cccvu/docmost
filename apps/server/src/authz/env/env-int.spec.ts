import { envInt } from './env-int';

describe('envInt', () => {
  it.each([undefined, '', '   '])(
    'unset or blank (%j) is the fallback',
    (raw) => {
      expect(envInt(raw, 7)).toBe(7);
    },
  );

  it.each([
    ['1', 1],
    ['120', 120],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
  ])('takes the canonical decimal %j', (raw, n) => {
    expect(envInt(raw, 7)).toBe(n);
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
    ' 120 ',
    '120\n',
    '12abc',
    'abc',
    'Infinity',
    '9007199254740992',
    '100000000000000000000',
  ])('%j is not a canonical integer >= 1: the fallback stands', (raw) => {
    expect(envInt(raw, 7)).toBe(7);
  });

  it('min moves the lower bound, in both directions', () => {
    expect(envInt('0', 7, 0)).toBe(0);
    expect(envInt('4', 7, 5)).toBe(7);
    expect(envInt('5', 7, 5)).toBe(5);
  });
});
