import { createHmac } from 'crypto';
import { signServiceToken } from './service-token';

describe('signServiceToken', () => {
  const saved = process.env.SERVICE_JWT_SECRET;

  afterEach(() => {
    process.env.SERVICE_JWT_SECRET = saved;
  });

  it('refuses to sign with a secret shorter than 32 characters', () => {
    process.env.SERVICE_JWT_SECRET = 'too-short';

    expect(() => signServiceToken()).toThrow(/too short/);
  });

  it('refuses to sign without JWT_SECRET', () => {
    delete process.env.SERVICE_JWT_SECRET;

    expect(() => signServiceToken()).toThrow(/SERVICE_JWT_SECRET is not set/);
  });

  it('does not sign with JWT_SECRET: the user secret is not the service secret', () => {
    delete process.env.SERVICE_JWT_SECRET;
    process.env.JWT_SECRET = 'jest-only-secret-0123456789-abcdefghij';

    expect(() => signServiceToken()).toThrow(/SERVICE_JWT_SECRET is not set/);
  });

  describe('with a valid secret', () => {
    const secret = 'alpha-bravo-charlie-delta-echo-foxtrot';

    beforeEach(() => {
      process.env.SERVICE_JWT_SECRET = secret;
    });

    const decode = (token: string) => {
      const [header, payload, signature] = token.split('.');
      return {
        header,
        payload,
        signature,
        headerJson: JSON.parse(Buffer.from(header, 'base64url').toString()),
        claims: JSON.parse(Buffer.from(payload, 'base64url').toString()),
      };
    };

    it('signs an HS256 token whose signature verifies with the secret and only with it', () => {
      const token = signServiceToken();
      const { header, payload, signature, headerJson } = decode(token);

      expect(token.split('.')).toHaveLength(3);
      expect(headerJson).toEqual({ alg: 'HS256', typ: 'JWT' });
      const expected = (key: string) =>
        createHmac('sha256', key).update(`${header}.${payload}`).digest('base64url');
      expect(signature).toBe(expected(secret));
      expect(signature).not.toBe(expected('y'.repeat(32)));
    });

    it('carries the service identity: sub, typ service and the notification-service audience', () => {
      const { claims } = decode(signServiceToken());

      expect(claims.iss).toBe('queue-worker');
      expect(claims.sub).toBe('queue-worker');
      expect(claims.typ).toBe('service');
      expect(claims.aud).toBe('notification-service');
    });

    it('expires after the requested ttl and not before it is issued', () => {
      const before = Math.floor(Date.now() / 1000);
      const { claims } = decode(signServiceToken(secret, 30));
      const after = Math.floor(Date.now() / 1000);

      expect(claims.iat).toBeGreaterThanOrEqual(before);
      expect(claims.iat).toBeLessThanOrEqual(after);
      expect(claims.exp - claims.iat).toBe(30);
      expect(claims.exp).toBeGreaterThan(after);
    });

    it('defaults to a one minute lifetime', () => {
      const { claims } = decode(signServiceToken());

      expect(claims.exp - claims.iat).toBe(60);
    });
  });
});
