import { getJwtSecret, MIN_JWT_SECRET_LENGTH } from './jwt-secret';

const GOOD = 'alpha-bravo-charlie-delta-echo-foxtrot';
const TEN_DISTINCT = 'abcdefghij' + 'jihgfedcba' + 'acegibdfhj' + 'aebfcgdh';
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
    process.env.JWT_SECRET = GOOD.slice(0, MIN_JWT_SECRET_LENGTH - 1);

    expect(() => getJwtSecret()).toThrow(/too short/);
  });

  it('returns a secret of the minimum length', () => {
    process.env.JWT_SECRET = GOOD.slice(0, MIN_JWT_SECRET_LENGTH);

    expect(getJwtSecret()).toBe(process.env.JWT_SECRET);
  });

  it('does not build the JWT strategy with the old public fallback secret', () => {
    delete process.env.JWT_SECRET;

    expect(() => new JwtStrategy({} as never)).toThrow('JWT_SECRET');
  });

  it('builds the JWT strategy when the secret is set', () => {
    process.env.JWT_SECRET = GOOD.slice(0, MIN_JWT_SECRET_LENGTH);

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
    ['nine distinct characters', 'abcdefghi'.repeat(5)],
  ];

  it.each(weak)('refuses a long JWT_SECRET made of %s', (_label, secret) => {
    process.env.JWT_SECRET = secret;

    expect(secret.length).toBeGreaterThanOrEqual(MIN_JWT_SECRET_LENGTH);
    expect(() => getJwtSecret()).toThrow(/too few distinct characters/);
  });

  it('accepts a secret with exactly ten distinct characters', () => {
    process.env.JWT_SECRET = TEN_DISTINCT;

    expect(getJwtSecret()).toBe(TEN_DISTINCT);
  });
});

describe('secret hygiene', () => {
  const saved = { jwt: process.env.JWT_SECRET };
  const good = GOOD;

  afterEach(() => {
    process.env.JWT_SECRET = saved.jwt;
  });

  const placeholders = [
    'replace-me',
    'REPLACE-ME',
    'changeme',
    'ChangeMe',
    'change-me',
    'your-secret-key',
    'Your-Secret-Key',
    'abcdefghij'.repeat(3) + '-Replace-Me',
    'replace_me',
    'REPLACE_ME',
    'replaceme',
    'ReplaceMe',
    'changeit',
    'ChangeIt',
    'your-secret-here',
    'Your-Secret-Here',
    'your_secret',
    'Your_Secret',
    '<your secret>',
    '<generate-with-openssl-rand-base64-48>',
    'prefix-' + 'abcdefghij'.repeat(2) + '-CHANGEIT',
  ];

  const repeated: Array<[string, string]> = [
    ['a 10 character unit repeated', 'abcdefghij'.repeat(4)],
    ['a 16 character unit repeated', 'abcdefghijklmnop'.repeat(3)],
    ['a unit repeated with a cut-short last copy', 'abcdefghij'.repeat(3) + 'abcd'],
    ['a word repeated', 'quick-brown-fox-'.repeat(3)],
  ];

  const padded: Array<[string, string]> = [
    ['a leading space', ' ' + good],
    ['a trailing space', good + ' '],
    ['a trailing newline', good + '\n'],
    ['a leading tab', '\t' + good],
  ];

  it.each(placeholders)('refuses the placeholder %s as JWT_SECRET', (placeholder) => {
    process.env.JWT_SECRET = placeholder;

    expect(() => getJwtSecret()).toThrow(/placeholder/);
  });

  it.each(padded)('refuses JWT_SECRET with %s', (_label, secret) => {
    process.env.JWT_SECRET = secret;

    expect(() => getJwtSecret()).toThrow(/whitespace/);
  });

  it.each(repeated)('refuses JWT_SECRET made of %s', (_label, secret) => {
    process.env.JWT_SECRET = secret;

    expect(secret.length).toBeGreaterThanOrEqual(MIN_JWT_SECRET_LENGTH);
    expect(() => getJwtSecret()).toThrow(/one short pattern repeated/);
  });

  it.each(['secret', 'SECRET'])('still refuses the short word %s as JWT_SECRET', (word) => {
    process.env.JWT_SECRET = word;

    expect(() => getJwtSecret()).toThrow(/JWT_SECRET/);
  });

  it('accepts a generated JWT_SECRET with no placeholder and no padding', () => {
    process.env.JWT_SECRET = good;

    expect(getJwtSecret()).toBe(good);
  });
});
