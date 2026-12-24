import { EXTERNAL_ID, externalIdMessage } from './external-id';

describe('EXTERNAL_ID', () => {
  it.each(['a', 'user.name+tag_1-2', 'x'.repeat(128)])('accepts %s', (id) => {
    expect(EXTERNAL_ID.test(id)).toBe(true);
  });

  it.each(['', 'x'.repeat(129), 'a@b', 'a b', 'a/b'])('refuses %j', (id) => {
    expect(EXTERNAL_ID.test(id)).toBe(false);
  });

  it('keeps no state between calls', () => {
    expect(EXTERNAL_ID.flags).toBe('');
    expect([EXTERNAL_ID.test('a'), EXTERNAL_ID.test('a')]).toEqual([
      true,
      true,
    ]);
  });

  it('names the field in its message', () => {
    expect(externalIdMessage('actorExternalId')).toBe(
      'actorExternalId must be 1-128 chars of [A-Za-z0-9._+-]',
    );
  });
});
