import * as http from 'http';
import { AddressInfo } from 'net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HttpService } from '@nestjs/axios';
import { of } from 'rxjs';
import { ProxyModule } from './proxy.module';

/**
 * Boots the real Nest app on an ephemeral port and drives it over HTTP, so
 * the route patterns are matched by Express itself. The downstream service is
 * a stubbed HttpService that records the exact URL the gateway would call.
 * (supertest is not a dependency of this package, so node:http is used.)
 */
describe('ProxyController routes over real HTTP', () => {
  let app: INestApplication;
  let port: number;
  let request: jest.Mock;

  const env = {
    AUTH_SERVICE_URL: 'http://auth.test',
    USER_SERVICE_URL: 'http://user.test',
    TASK_SERVICE_URL: 'http://task.test',
    NOTIFICATION_SERVICE_URL: 'http://notification.test',
  };
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const [key, value] of Object.entries(env)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    request = jest.fn(() => of({ status: 200, data: { ok: true } } as any));

    const moduleRef = await Test.createTestingModule({ imports: [ProxyModule] })
      .overrideProvider(HttpService)
      .useValue({ request })
      .compile();
    app = moduleRef.createNestApplication();
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  beforeEach(() => request.mockClear());

  function get(path: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        })
        .on('error', reject);
    });
  }

  const downstreamUrl = () => request.mock.calls[0][0].url as string;

  it('forwards the bare prefix without a trailing slash or "undefined"', async () => {
    const res = await get('/api/tasks');

    expect(res.status).toBe(200);
    expect(request).toHaveBeenCalledTimes(1);
    expect(downstreamUrl()).toBe('http://task.test/api/tasks');
  });

  it('forwards a single subpath', async () => {
    const res = await get('/api/tasks/abc');

    expect(res.status).toBe(200);
    expect(downstreamUrl()).toBe('http://task.test/api/tasks/abc');
  });

  it('forwards a nested subpath', async () => {
    await get('/api/tasks/abc/comments/7');

    expect(downstreamUrl()).toBe('http://task.test/api/tasks/abc/comments/7');
  });

  it('keeps the query string on a subpath', async () => {
    await get('/api/tasks/abc?status=done&page=2');

    expect(downstreamUrl()).toBe(
      'http://task.test/api/tasks/abc?status=done&page=2',
    );
  });

  it('keeps the query string on the bare prefix', async () => {
    await get('/api/tasks?status=done');

    expect(downstreamUrl()).toBe('http://task.test/api/tasks?status=done');
  });

  it('does not add a trailing slash when the request has one', async () => {
    await get('/api/tasks/');

    expect(downstreamUrl()).toBe('http://task.test/api/tasks');
  });

  it('does not swallow a subpath that starts with the letters "path"', async () => {
    await get('/api/tasks/abcpath');

    expect(downstreamUrl()).toBe('http://task.test/api/tasks/abcpath');
  });

  describe('encoded slashes in the subpath', () => {
    it('keeps an encoded slash inside one segment', async () => {
      const res = await get('/api/tasks/a%2Fb');

      expect(res.status).toBe(200);
      expect(downstreamUrl()).toBe('http://task.test/api/tasks/a%2Fb');
    });

    it('keeps an encoded slash next to real segment boundaries', async () => {
      await get('/api/tasks/x/a%2Fb/y?next=%2Fhome');

      expect(downstreamUrl()).toBe('http://task.test/api/tasks/x/a%2Fb/y?next=%2Fhome');
    });

    it('matches the route prefix case-insensitively like Express does', async () => {
      await get('/API/Tasks/abc');

      expect(downstreamUrl()).toBe('http://task.test/api/tasks/abc');
    });
  });

  describe('dot segments in the subpath', () => {
    // node:http sends the path exactly as given, so raw ".." reaches Express.
    it('rejects an encoded slash that decodes to a parent segment', async () => {
      const res = await get('/api/tasks/..%2Fusers');

      expect(res.status).toBe(400);
      expect(request).not.toHaveBeenCalled();
    });

    it('rejects a literal ".." segment sent raw', async () => {
      const res = await get('/api/tasks/a/../b');

      expect(res.status).toBe(400);
      expect(request).not.toHaveBeenCalled();
    });

    it('rejects a "." segment', async () => {
      const res = await get('/api/tasks/a/./b');

      expect(res.status).toBe(400);
      expect(request).not.toHaveBeenCalled();
    });

    it('rejects dot segments hidden inside one encoded segment', async () => {
      const res = await get('/api/tasks/a%2F..%2Fb');

      expect(res.status).toBe(400);
      expect(request).not.toHaveBeenCalled();
    });

    it('rejects an encoded dot segment', async () => {
      const res = await get('/api/tasks/%2e%2e/users');

      expect(res.status).toBe(400);
      expect(request).not.toHaveBeenCalled();
    });

    it('rejects a malformed percent escape', async () => {
      const res = await get('/api/tasks/%zz');

      expect(res.status).toBe(400);
      expect(request).not.toHaveBeenCalled();
    });

    it('still forwards a segment that merely contains dots', async () => {
      const res = await get('/api/tasks/a..b/v1.2');

      expect(res.status).toBe(200);
      expect(downstreamUrl()).toBe('http://task.test/api/tasks/a..b/v1.2');
    });

    it('forwards a space and a percent sign encoded', async () => {
      await get('/api/tasks/a%20b/50%25');

      expect(downstreamUrl()).toBe('http://task.test/api/tasks/a%20b/50%25');
    });
  });

  it('forwards end-to-end headers but not hop-by-hop ones or content-length', async () => {
    await new Promise<void>((resolve, reject) => {
      const body = JSON.stringify({ title: 'a task' });
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/tasks',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            authorization: 'Bearer t',
            connection: 'close',
            te: 'trailers',
            upgrade: 'h2c',
            'keep-alive': 'timeout=5',
          },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      req.on('error', reject);
      req.end(body);
    });

    const headers = request.mock.calls[0][0].headers as Record<string, string>;
    expect(headers).toEqual(
      expect.objectContaining({
        authorization: 'Bearer t',
        'content-type': 'application/json',
      }),
    );
    for (const name of [
      'host',
      'connection',
      'keep-alive',
      'te',
      'upgrade',
      'content-length',
      'transfer-encoding',
    ]) {
      expect(headers).not.toHaveProperty(name);
    }
  });

  it.each([
    ['auth', 'http://auth.test'],
    ['users', 'http://user.test'],
    ['tasks', 'http://task.test'],
    ['notifications', 'http://notification.test'],
  ])('routes /api/%s (bare and subpath) to its own service', async (prefix, base) => {
    await get(`/api/${prefix}`);
    await get(`/api/${prefix}/x/y?z=1`);

    expect(request.mock.calls.map((c) => c[0].url)).toEqual([
      `${base}/api/${prefix}`,
      `${base}/api/${prefix}/x/y?z=1`,
    ]);
  });
});

/**
 * The same real-HTTP harness, but with a downstream that misbehaves, so the
 * breaker and the fallback are exercised through Express and not only by
 * calling the controller directly.
 */
describe('ProxyController breaker over real HTTP', () => {
  let app: INestApplication;
  let port: number;
  let request: jest.Mock;

  beforeAll(async () => {
    request = jest.fn();
    const moduleRef = await Test.createTestingModule({ imports: [ProxyModule] })
      .overrideProvider(HttpService)
      .useValue({ request })
      .compile();
    app = moduleRef.createNestApplication();
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
  });

  function get(path: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        })
        .on('error', reject);
    });
  }

  it('passes a 500 through to the client and keeps the circuit closed', async () => {
    request.mockReturnValue(of({ status: 500, data: { message: 'bug' } } as any));

    for (let i = 0; i < 12; i++) {
      const res = await get('/api/users/1');
      expect(res.status).toBe(500);
      expect(JSON.parse(res.body)).toEqual({ message: 'bug' });
    }
    expect(request).toHaveBeenCalledTimes(12);
  });

  // A different service from the test above: breakers are per service and
  // keep their rolling window, so its successes must not dilute this one.
  it('answers HTTP 503 once repeated 502s open the circuit', async () => {
    request.mockClear();
    request.mockReturnValue(of({ status: 502, data: { message: 'bad gateway' } } as any));

    for (let i = 0; i < 10; i++) {
      const res = await get('/api/auth/1');
      expect(res.status).toBe(502);
    }
    request.mockClear();
    const res = await get('/api/auth/1');

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual(
      expect.objectContaining({ statusCode: 503, circuit: 'open' }),
    );
    expect(request).not.toHaveBeenCalled();
  });
});
