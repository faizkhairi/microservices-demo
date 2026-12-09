import { getServiceJwtSecret, MIN_JWT_SECRET_LENGTH } from './jwt-secret';

const GOOD = 'alpha-bravo-charlie-delta-echo-foxtrot';
const TEN_DISTINCT_SERVICE = 'qrstuvwxyz' + 'zyxwvutsrq' + 'qsuwyrtvxz' + 'qtrusvwy';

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
    process.env.SERVICE_JWT_SECRET = GOOD.slice(0, MIN_JWT_SECRET_LENGTH - 1);

    expect(() => getServiceJwtSecret()).toThrow(/SERVICE_JWT_SECRET is too short/);
  });

  it('returns a service secret of the minimum length', () => {
    process.env.SERVICE_JWT_SECRET = GOOD.slice(0, MIN_JWT_SECRET_LENGTH);

    expect(getServiceJwtSecret()).toBe(process.env.SERVICE_JWT_SECRET);
  });

  it('reads SERVICE_JWT_SECRET, never JWT_SECRET', () => {
    delete process.env.SERVICE_JWT_SECRET;

    expect(process.env.JWT_SECRET).toBeTruthy();
    expect(() => getServiceJwtSecret()).toThrow(/SERVICE_JWT_SECRET/);
  });
});

describe('secret variety', () => {
  const saved = { service: process.env.SERVICE_JWT_SECRET };

  afterEach(() => {
    process.env.SERVICE_JWT_SECRET = saved.service;
  });

  const weak: Array<[string, string]> = [
    ['one repeated character', 'a'.repeat(40)],
    ['two alternating characters', 'ab'.repeat(20)],
    ['seven distinct characters', 'abcdefg'.repeat(6)],
    ['nine distinct characters', 'abcdefghi'.repeat(5)],
  ];

  it.each(weak)('refuses a long SERVICE_JWT_SECRET made of %s', (_label, secret) => {
    process.env.SERVICE_JWT_SECRET = secret;

    expect(secret.length).toBeGreaterThanOrEqual(MIN_JWT_SECRET_LENGTH);
    expect(() => getServiceJwtSecret()).toThrow(/too few distinct characters/);
  });

  it('accepts a secret with exactly ten distinct characters', () => {
    process.env.SERVICE_JWT_SECRET = TEN_DISTINCT_SERVICE;

    expect(getServiceJwtSecret()).toBe(TEN_DISTINCT_SERVICE);
  });
});

describe('secret hygiene', () => {
  const saved = { service: process.env.SERVICE_JWT_SECRET };
  const good = GOOD;

  afterEach(() => {
    process.env.SERVICE_JWT_SECRET = saved.service;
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

  it.each(placeholders)('refuses the placeholder %s as SERVICE_JWT_SECRET', (placeholder) => {
    process.env.SERVICE_JWT_SECRET = placeholder;

    expect(() => getServiceJwtSecret()).toThrow(/placeholder/);
  });

  it.each(padded)('refuses SERVICE_JWT_SECRET with %s', (_label, secret) => {
    process.env.SERVICE_JWT_SECRET = secret;

    expect(() => getServiceJwtSecret()).toThrow(/whitespace/);
  });

  it.each(repeated)('refuses SERVICE_JWT_SECRET made of %s', (_label, secret) => {
    process.env.SERVICE_JWT_SECRET = secret;

    expect(secret.length).toBeGreaterThanOrEqual(MIN_JWT_SECRET_LENGTH);
    expect(() => getServiceJwtSecret()).toThrow(/one short pattern repeated/);
  });

  it.each(['secret', 'SECRET'])('still refuses the short word %s as SERVICE_JWT_SECRET', (word) => {
    process.env.SERVICE_JWT_SECRET = word;

    expect(() => getServiceJwtSecret()).toThrow(/SERVICE_JWT_SECRET/);
  });

  it('accepts a generated SERVICE_JWT_SECRET with no placeholder and no padding', () => {
    process.env.SERVICE_JWT_SECRET = good;

    expect(getServiceJwtSecret()).toBe(good);
  });
});
