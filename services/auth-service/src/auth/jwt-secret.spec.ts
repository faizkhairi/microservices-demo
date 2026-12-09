import { getJwtSecret, MIN_JWT_SECRET_LENGTH } from './jwt-secret';
import { JwtStrategy } from './strategies/jwt.strategy';

describe('JWT secret', () => {
  const saved = process.env.JWT_SECRET;

  afterEach(() => {
    process.env.JWT_SECRET = saved;
  });

  it('refuses a missing JWT_SECRET with a clear message', () => {
    delete process.env.JWT_SECRET;

    expect(() => getJwtSecret()).toThrow(/JWT_SECRET is not set.*\.env\.example/);
  });

  it('refuses a secret shorter than the minimum', () => {
    process.env.JWT_SECRET = 'abcdefgh'.repeat(4).slice(0, MIN_JWT_SECRET_LENGTH - 1);

    expect(() => getJwtSecret()).toThrow(/too short/);
  });

  it('returns a secret of the minimum length', () => {
    process.env.JWT_SECRET = 'abcdefgh'.repeat(4).slice(0, MIN_JWT_SECRET_LENGTH);

    expect(getJwtSecret()).toBe(process.env.JWT_SECRET);
  });

  it('does not build the JWT strategy with the old public fallback secret', () => {
    delete process.env.JWT_SECRET;

    expect(() => new JwtStrategy({} as never)).toThrow('JWT_SECRET');
  });

  it('builds the JWT strategy when the secret is set', () => {
    process.env.JWT_SECRET = 'abcdefgh'.repeat(4).slice(0, MIN_JWT_SECRET_LENGTH);

    expect(() => new JwtStrategy({} as never)).not.toThrow();
  });
});

describe('secret variety', () => {
  const saved = { jwt: process.env.JWT_SECRET };

  afterEach(() => {
    process.env.JWT_SECRET = saved.jwt;
  });

  const weak: Array<[string, string]> = [
    ['one repeated character', 'a'.repeat(40)],
    ['two alternating characters', 'ab'.repeat(20)],
    ['seven distinct characters', 'abcdefg'.repeat(6)],
  ];

  it.each(weak)('refuses a long JWT_SECRET made of %s', (_label, secret) => {
    process.env.JWT_SECRET = secret;

    expect(secret.length).toBeGreaterThanOrEqual(MIN_JWT_SECRET_LENGTH);
    expect(() => getJwtSecret()).toThrow(/too few distinct characters/);
  });

  it('accepts a secret with exactly eight distinct characters', () => {
    process.env.JWT_SECRET = 'abcdefgh'.repeat(5);

    expect(getJwtSecret()).toBe('abcdefgh'.repeat(5));
  });
});
