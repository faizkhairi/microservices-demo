import { getJwtSecret, getServiceJwtSecret, MIN_JWT_SECRET_LENGTH } from './jwt-secret';
import { JwtStrategy } from './jwt.strategy';
import { ServiceJwtStrategy } from './service-jwt.strategy';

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

    expect(() => new JwtStrategy()).toThrow('JWT_SECRET');
  });

  it('builds the JWT strategy when the secret is set', () => {
    process.env.JWT_SECRET = 'abcdefgh'.repeat(4).slice(0, MIN_JWT_SECRET_LENGTH);

    expect(() => new JwtStrategy()).not.toThrow();
  });
});

describe('service JWT secret', () => {
  const saved = process.env.SERVICE_JWT_SECRET;

  afterEach(() => {
    process.env.SERVICE_JWT_SECRET = saved;
  });

  it('refuses a missing SERVICE_JWT_SECRET with a clear message', () => {
    delete process.env.SERVICE_JWT_SECRET;

    expect(() => getServiceJwtSecret()).toThrow(/SERVICE_JWT_SECRET is not set.*\.env\.example/);
  });

  it('refuses a service secret shorter than the minimum', () => {
    process.env.SERVICE_JWT_SECRET = 'abcdefgh'.repeat(4).slice(0, MIN_JWT_SECRET_LENGTH - 1);

    expect(() => getServiceJwtSecret()).toThrow(/SERVICE_JWT_SECRET is too short/);
  });

  it('returns a service secret of the minimum length', () => {
    process.env.SERVICE_JWT_SECRET = 'abcdefgh'.repeat(4).slice(0, MIN_JWT_SECRET_LENGTH);

    expect(getServiceJwtSecret()).toBe(process.env.SERVICE_JWT_SECRET);
  });

  it('reads SERVICE_JWT_SECRET, never JWT_SECRET', () => {
    delete process.env.SERVICE_JWT_SECRET;

    expect(process.env.JWT_SECRET).toBeTruthy();
    expect(() => getServiceJwtSecret()).toThrow(/SERVICE_JWT_SECRET/);
  });
});

describe('service JWT strategy secret', () => {
  const saved = process.env.SERVICE_JWT_SECRET;

  afterEach(() => {
    process.env.SERVICE_JWT_SECRET = saved;
  });

  it('does not build without SERVICE_JWT_SECRET, even when JWT_SECRET is set', () => {
    delete process.env.SERVICE_JWT_SECRET;

    expect(() => new ServiceJwtStrategy()).toThrow('SERVICE_JWT_SECRET');
  });

  it('builds when SERVICE_JWT_SECRET is set', () => {
    process.env.SERVICE_JWT_SECRET = 'abcdefgh'.repeat(5);

    expect(() => new ServiceJwtStrategy()).not.toThrow();
  });
});

describe('secret variety', () => {
  const saved = { jwt: process.env.JWT_SECRET, service: process.env.SERVICE_JWT_SECRET };

  afterEach(() => {
    process.env.JWT_SECRET = saved.jwt;
    process.env.SERVICE_JWT_SECRET = saved.service;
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

  it.each(weak)('refuses a long SERVICE_JWT_SECRET made of %s', (_label, secret) => {
    process.env.SERVICE_JWT_SECRET = secret;

    expect(() => getServiceJwtSecret()).toThrow(/too few distinct characters/);
  });

  it('accepts a secret with exactly eight distinct characters', () => {
    process.env.JWT_SECRET = 'abcdefgh'.repeat(5);
    process.env.SERVICE_JWT_SECRET = 'stuvwxyz'.repeat(5);

    expect(getJwtSecret()).toBe('abcdefgh'.repeat(5));
    expect(getServiceJwtSecret()).toBe('stuvwxyz'.repeat(5));
  });
});
