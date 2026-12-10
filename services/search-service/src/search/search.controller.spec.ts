import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import { SearchModule } from './search.module';
import { SearchService } from './search.service';

/**
 * Drives the real SearchModule (controller, guard, strategy) over HTTP, with
 * only SearchService replaced. Importing the module, not the pieces, means a
 * guard that exists but is not wired into the module fails here.
 */
describe('SearchController authentication', () => {
  let app: INestApplication;
  let base: string;
  const search = jest.fn();
  const healthCheck = jest.fn();

  const secret = process.env.JWT_SECRET as string;
  const sign = (
    claims: object,
    opts: { secret?: string; issuer?: string | null; algorithm?: jwt.Algorithm; expiresIn?: number } = {},
  ) =>
    jwt.sign(claims, opts.secret ?? secret, {
      algorithm: opts.algorithm ?? 'HS256',
      ...(opts.issuer === null ? {} : { issuer: opts.issuer ?? 'auth-service' }),
      expiresIn: opts.expiresIn ?? 300,
    });
  const accessToken = () => sign({ sub: 'user-1', email: 'u1@example.com' });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [SearchModule] })
      .overrideProvider(SearchService)
      .useValue({ search, healthCheck })
      .compile();
    app = moduleRef.createNestApplication();
    await app.listen(0);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    search.mockReset().mockResolvedValue({ total: 0, hits: [] });
    healthCheck.mockReset().mockResolvedValue({ status: 'green', index: 'tasks' });
  });

  const get = (path: string, token?: string) =>
    fetch(`${base}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

  it('rejects a request without a token', async () => {
    const res = await get('/search?q=write');

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it('accepts a user access token and searches as the token subject', async () => {
    const res = await get('/search?q=write', accessToken());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ total: 0, hits: [] });
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('write', 'user-1');
  });

  it('searches with an empty query string when q is absent', async () => {
    const res = await get('/search', accessToken());

    expect(res.status).toBe(200);
    expect(search).toHaveBeenCalledWith('', 'user-1');
  });

  describe('q must be a single string of at most 256 characters', () => {
    it.each([
      ['repeated', '/search?q=a&q=b'],
      ['an object', '/search?q[a]=b'],
      ['an array', '/search?q[]=a'],
    ])('returns 400 when q is %s', async (_label, path) => {
      const res = await get(path, accessToken());

      expect(res.status).toBe(400);
      expect(search).not.toHaveBeenCalled();
    });

    it('returns 400 when q is longer than 256 characters', async () => {
      const res = await get(`/search?q=${'a'.repeat(257)}`, accessToken());

      expect(res.status).toBe(400);
      expect(search).not.toHaveBeenCalled();
    });

    it('accepts a q of exactly 256 characters', async () => {
      const res = await get(`/search?q=${'a'.repeat(256)}`, accessToken());

      expect(res.status).toBe(200);
      expect(search).toHaveBeenCalledWith('a'.repeat(256), 'user-1');
    });
  });

  it('rejects an expired token', async () => {
    const res = await get('/search?q=a', sign({ sub: 'user-1', email: 'u1@example.com' }, { expiresIn: -60 }));

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects a token with no sub', async () => {
    const res = await get('/search?q=a', sign({ email: 'u1@example.com' }));

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects a non-Bearer Authorization header', async () => {
    const res = await fetch(`${base}/search?q=a`, { headers: { authorization: 'Basic x' } });

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects a refresh token', async () => {
    const res = await get('/search?q=a', sign({ sub: 'user-1', email: 'u1@example.com', typ: 'refresh' }));

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects a service token', async () => {
    const res = await get('/search?q=a', sign({ sub: 'user-1', email: 'u1@example.com', typ: 'service' }));

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects a token with the wrong issuer', async () => {
    const res = await get('/search?q=a', sign({ sub: 'user-1', email: 'u1@example.com' }, { issuer: 'someone-else' }));

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects a token with no issuer', async () => {
    const res = await get('/search?q=a', sign({ sub: 'user-1', email: 'u1@example.com' }, { issuer: null }));

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects an unsigned (alg none) token', async () => {
    const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
      sub: 'user-1',
      email: 'u1@example.com',
      iss: 'auth-service',
      exp: Math.floor(Date.now() / 1000) + 300,
    })}.`;

    const res = await get('/search?q=a', unsigned);

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects a token signed with a different secret', async () => {
    const res = await get(
      '/search?q=a',
      sign({ sub: 'user-1', email: 'u1@example.com' }, { secret: 'a-different-secret-0123456789-abcdefghij' }),
    );

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects a token signed with HS512 even when the secret is right', async () => {
    const res = await get('/search?q=a', sign({ sub: 'user-1', email: 'u1@example.com' }, { algorithm: 'HS512' }));

    expect(res.status).toBe(401);
    expect(search).not.toHaveBeenCalled();
  });

  describe('a userId query parameter is rejected, so the caller cannot choose whose tasks to search', () => {
    it.each([
      ['a value', '/search?q=a&userId=x'],
      ['an empty value', '/search?q=a&userId='],
      ['a bare key', '/search?q=a&userId'],
      ['repeated keys', '/search?q=a&userId=a&userId=b'],
      ['bracket syntax', '/search?q=a&userId[]=a'],
    ])('returns 400 for %s', async (_label, path) => {
      const res = await get(path, accessToken());

      expect(res.status).toBe(400);
      expect(search).not.toHaveBeenCalled();
    });

    it('still returns 401 before 400 when there is no token', async () => {
      const res = await get('/search?q=a&userId=x');

      expect(res.status).toBe(401);
    });
  });

  it('serves /search/health without a token', async () => {
    const res = await get('/search/health');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'green', index: 'tasks' });
  });
});
