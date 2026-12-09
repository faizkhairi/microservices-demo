import { signServiceToken } from './service-token';

describe('signServiceToken', () => {
  const saved = process.env.JWT_SECRET;

  afterEach(() => {
    process.env.JWT_SECRET = saved;
  });

  it('refuses to sign with a secret shorter than 32 characters', () => {
    process.env.JWT_SECRET = 'too-short';

    expect(() => signServiceToken()).toThrow(/too short/);
  });

  it('refuses to sign without JWT_SECRET', () => {
    delete process.env.JWT_SECRET;

    expect(() => signServiceToken()).toThrow(/JWT_SECRET is not set/);
  });

  it('signs with a secret of 32 characters or more', () => {
    process.env.JWT_SECRET = 'x'.repeat(32);

    expect(signServiceToken().split('.')).toHaveLength(3);
  });
});
