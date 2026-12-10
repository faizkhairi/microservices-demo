import * as http from 'http';
import * as zlib from 'zlib';
import { AddressInfo } from 'net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HttpService } from '@nestjs/axios';
import { of } from 'rxjs';
import { ProxyModule } from './proxy.module';
import { ProxyController } from './proxy.controller';
import { PATH_METADATA } from '@nestjs/common/constants';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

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
    app = moduleRef.createNestApplication({ bodyParser: false });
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
    expect(downstreamUrl()).toBe('http://task.test/tasks');
  });

  it('forwards a single subpath', async () => {
    const res = await get('/api/tasks/abc');

    expect(res.status).toBe(200);
    expect(downstreamUrl()).toBe('http://task.test/tasks/abc');
  });

  it('forwards a nested subpath', async () => {
    await get('/api/tasks/abc/comments/7');

    expect(downstreamUrl()).toBe('http://task.test/tasks/abc/comments/7');
  });

  it('keeps the query string on a subpath', async () => {
    await get('/api/tasks/abc?status=done&page=2');

    expect(downstreamUrl()).toBe(
      'http://task.test/tasks/abc?status=done&page=2',
    );
  });

  it('keeps the query string on the bare prefix', async () => {
    await get('/api/tasks?status=done');

    expect(downstreamUrl()).toBe('http://task.test/tasks?status=done');
  });

  it('does not add a trailing slash when the request has one', async () => {
    await get('/api/tasks/');

    expect(downstreamUrl()).toBe('http://task.test/tasks');
  });

  it('does not swallow a subpath that starts with the letters "path"', async () => {
    await get('/api/tasks/abcpath');

    expect(downstreamUrl()).toBe('http://task.test/tasks/abcpath');
  });

  describe('absolute-form request target', () => {
    // A client may send "GET http://host/path" (RFC 9112 section 3.2.2) and
    // Express still routes it by pathname. The host is ignored.
    it('forwards the pathname and query, never a doubled path', async () => {
      const res = await get('http://gateway.invalid/api/tasks/abc/d?x=1');

      expect(res.status).toBe(200);
      expect(downstreamUrl()).toBe('http://task.test/tasks/abc/d?x=1');
    });

    it('forwards the bare prefix', async () => {
      await get('http://gateway.invalid/api/tasks');

      expect(downstreamUrl()).toBe('http://task.test/tasks');
    });

    it('still rejects dot segments', async () => {
      const res = await get('http://gateway.invalid/api/tasks/a/../b');

      expect(res.status).toBe(400);
      expect(request).not.toHaveBeenCalled();
    });
  });

  describe('encoded slashes in the subpath', () => {
    it('keeps an encoded slash inside one segment', async () => {
      const res = await get('/api/tasks/a%2Fb');

      expect(res.status).toBe(200);
      expect(downstreamUrl()).toBe('http://task.test/tasks/a%2Fb');
    });

    it('keeps an encoded slash next to real segment boundaries', async () => {
      await get('/api/tasks/x/a%2Fb/y?next=%2Fhome');

      expect(downstreamUrl()).toBe('http://task.test/tasks/x/a%2Fb/y?next=%2Fhome');
    });

    it('matches the route prefix case-insensitively like Express does', async () => {
      await get('/API/Tasks/abc');

      expect(downstreamUrl()).toBe('http://task.test/tasks/abc');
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
      expect(downstreamUrl()).toBe('http://task.test/tasks/a..b/v1.2');
    });

    it('forwards a space and a percent sign encoded', async () => {
      await get('/api/tasks/a%20b/50%25');

      expect(downstreamUrl()).toBe('http://task.test/tasks/a%20b/50%25');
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
      `${base}/${prefix}`,
      `${base}/${prefix}/x/y?z=1`,
    ]);
  });

  // The services mount their controllers at the bare prefix (`@Controller('auth')`)
  // and set no global prefix, so `/api` exists only on the gateway.
  describe('client path to downstream path mapping', () => {
    it('sends a client request to /api/auth/me downstream as /auth/me, query kept', async () => {
      await get('/api/auth/me?expand=profile&x=%2F');

      expect(downstreamUrl()).toBe('http://auth.test/auth/me?expand=profile&x=%2F');
    });

  });

  // Ties the gateway to the services it proxies: every `api/<prefix>` route the
  // gateway serves must match a controller the service really mounts at the bare
  // `<prefix>`, with no global prefix in front of it.
  describe("gateway prefixes match the services' controllers", () => {
    const services: Record<string, string> = {
      auth: 'auth-service',
      users: 'user-service',
      tasks: 'task-service',
      notifications: 'notification-service',
    };
    const servicesDir = join(__dirname, '..', '..', '..');
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return sources(path);
        return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [path] : [];
      });

    it('proxies exactly the prefixes listed here', () => {
      const prefixes = new Set<string>();
      for (const name of Object.getOwnPropertyNames(ProxyController.prototype)) {
        const paths = Reflect.getMetadata(PATH_METADATA, ProxyController.prototype[name as never]);
        for (const path of [paths].flat().filter((p): p is string => typeof p === 'string')) {
          const match = /^api\/([^/*]+)/.exec(path);
          if (match) prefixes.add(match[1]);
        }
      }

      expect([...prefixes].sort()).toEqual(Object.keys(services).sort());
    });

    it.each(Object.entries(services))(
      'finds @Controller(%p) in %s and no global prefix',
      (prefix, service) => {
        const files = sources(join(servicesDir, service, 'src'));
        const text = files.map((file) => readFileSync(file, 'utf8')).join('\n');

        expect(text).toMatch(new RegExp(String.raw`@Controller\(\s*['"]${prefix}['"]\s*\)`));
        expect(text).not.toContain('setGlobalPrefix');
      },
    );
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
    app = moduleRef.createNestApplication({ bodyParser: false });
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
  });

  function get(path: string): Promise<{ status: number; body: string; retryAfter?: string }> {
    return new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body,
              retryAfter: res.headers['retry-after'] as string | undefined,
            }),
          );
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
    expect(res.retryAfter).toBe('30');
    expect(request).not.toHaveBeenCalled();
  });
});

interface Recorded {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  raw: Buffer;
}

/**
 * The real HttpService against a recording downstream, so what is asserted is
 * what actually crosses the wire, not what the controller passed to a stub.
 */
describe('ProxyController against a recording downstream', () => {
  let app: INestApplication;
  let gatewayPort: number;
  let downstream: http.Server;
  let recorded: Recorded[];
  /** Headers as the gateway received them, before any forwarding. */
  let seenByGateway: http.IncomingHttpHeaders[];
  let savedUrl: string | undefined;

  beforeAll(async () => {
    recorded = [];
    seenByGateway = [];
    downstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        recorded.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString(),
          raw: Buffer.concat(chunks),
        });
        if (req.url?.endsWith('/unavailable')) {
          res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '30' });
          res.end(JSON.stringify({ message: 'down for maintenance' }));
          return;
        }
        if (req.url?.endsWith('/unavailable-no-hint')) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'down' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'retry-after': '99' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => downstream.listen(0, '127.0.0.1', resolve));

    savedUrl = process.env.TASK_SERVICE_URL;
    process.env.TASK_SERVICE_URL = `http://127.0.0.1:${(downstream.address() as AddressInfo).port}`;

    const moduleRef = await Test.createTestingModule({ imports: [ProxyModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.use((req: http.IncomingMessage, _res: unknown, next: () => void) => {
      seenByGateway.push(req.headers);
      next();
    });
    await app.listen(0);
    gatewayPort = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
    await new Promise((resolve) => downstream.close(resolve));
    if (savedUrl === undefined) delete process.env.TASK_SERVICE_URL;
    else process.env.TASK_SERVICE_URL = savedUrl;
  });

  beforeEach(() => {
    recorded.length = 0;
    seenByGateway.length = 0;
  });

  function send(
    method: string,
    path: string,
    options: { headers?: http.OutgoingHttpHeaders; chunks?: (string | Buffer)[] } = {},
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: gatewayPort, path, method, headers: options.headers },
        (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
          );
        },
      );
      req.on('error', reject);
      const chunks = options.chunks ?? [];
      chunks.slice(0, -1).forEach((chunk) => req.write(chunk));
      req.end(chunks.length ? chunks[chunks.length - 1] : undefined);
    });
  }

  describe('downstream path', () => {
    it('arrives without the gateway /api prefix, query kept', async () => {
      await send('GET', '/api/tasks/abc?status=done&page=2');

      expect(recorded[0].url).toBe('/tasks/abc?status=done&page=2');
    });
  });

  describe('request bodies', () => {
    it.each(['GET', 'HEAD', 'OPTIONS'])(
      'sends no body and no content headers on a %s',
      async (method) => {
        await send(method, '/api/tasks/abc');

        expect(recorded).toHaveLength(1);
        expect(recorded[0].body).toBe('');
        for (const name of ['content-type', 'content-length', 'transfer-encoding']) {
          expect(recorded[0].headers).not.toHaveProperty(name);
        }
      },
    );

    it('sends no body on a DELETE that had none', async () => {
      await send('DELETE', '/api/tasks/abc');

      expect(recorded[0].body).toBe('');
      expect(recorded[0].headers).not.toHaveProperty('content-type');
    });

    it('sends no body on a POST with an empty body', async () => {
      await send('POST', '/api/tasks', { headers: { 'content-length': 0 } });

      // axios itself defaults a bodyless POST to a form content-type; the
      // gateway must not send the parser's {} as JSON.
      expect(recorded[0].body).toBe('');
      expect(recorded[0].headers['content-type']).not.toContain('json');
    });

    it('still delivers a POST body intact', async () => {
      const body = JSON.stringify({ title: 'a task', tags: ['x', 'y'] });
      await send('POST', '/api/tasks', {
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        chunks: [body],
      });

      expect(recorded[0].method).toBe('POST');
      expect(recorded[0].headers['content-type']).toContain('application/json');
      expect(JSON.parse(recorded[0].body)).toEqual({ title: 'a task', tags: ['x', 'y'] });
    });

    describe('bodies the default parsers would mangle', () => {
      const post = (contentType: string, payload: Buffer) =>
        send('POST', '/api/tasks/upload', {
          headers: { 'content-type': contentType, 'content-length': payload.length },
          chunks: [payload],
        });

      it.each([
        ['text/plain; charset=utf-8', Buffer.from('plain text\nsecond line')],
        ['application/xml', Buffer.from('<task id="1"><title>a &amp; b</title></task>')],
        // Bytes that are not valid UTF-8: any decode and re-encode would change them.
        ['application/octet-stream', Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x0d, 0x0a])],
        ['application/x-www-form-urlencoded', Buffer.from('a=1&a=2&b=x%20y&c=')],
      ])('forwards a %s body byte for byte with its content-type', async (type, payload) => {
        await post(type, payload);

        expect(recorded[0].raw.equals(payload)).toBe(true);
        expect(recorded[0].headers['content-type']).toBe(type);
      });

      it('forwards a gzip content-encoding body as the compressed bytes, with its header', async () => {
        const payload = zlib.gzipSync(JSON.stringify({ title: 'zipped', pad: 'x'.repeat(200) }));

        await send('POST', '/api/tasks/upload', {
          headers: {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
            'content-length': payload.length,
          },
          chunks: [payload],
        });

        // Not inflated on the way: the downstream decodes it itself.
        expect(recorded[0].raw.equals(payload)).toBe(true);
        expect(recorded[0].headers['content-encoding']).toBe('gzip');
        expect(recorded[0].headers['content-type']).toBe('application/json');
      });

      it('forwards a multipart body byte for byte with its boundary', async () => {
        const boundary = '----gatewayBoundary7MA4YWxk';
        const payload = Buffer.concat([
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nhello\r\n` +
              `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n` +
              `Content-Type: application/octet-stream\r\n\r\n`,
          ),
          Buffer.from([0x00, 0xff, 0xfe, 0x80]),
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        const type = `multipart/form-data; boundary=${boundary}`;

        await post(type, payload);

        expect(recorded[0].raw.equals(payload)).toBe(true);
        expect(recorded[0].headers['content-type']).toBe(type);
      });

      it('answers 413 for a body announced over the limit and does not forward it', async () => {
        const payload = Buffer.alloc(1024 * 1024 + 1, 0x61);

        const res = await post('application/octet-stream', payload);

        expect(res.status).toBe(413);
        expect(recorded).toHaveLength(0);
      });

      it('answers 413 for a chunked body that grows past the limit', async () => {
        const res = await send('POST', '/api/tasks/upload', {
          headers: { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
          chunks: [Buffer.alloc(600_000, 0x61), Buffer.alloc(600_000, 0x61)],
        });

        expect(res.status).toBe(413);
        expect(recorded).toHaveLength(0);
      });

      it('still forwards a body just under the limit', async () => {
        const payload = Buffer.alloc(1024 * 1024, 0x61);

        const res = await post('application/octet-stream', payload);

        expect(res.status).toBe(200);
        expect(recorded[0].raw.equals(payload)).toBe(true);
      });
    });

    it('still delivers a DELETE body that was sent', async () => {
      const body = JSON.stringify({ ids: [1, 2] });
      await send('DELETE', '/api/tasks', {
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        chunks: [body],
      });

      expect(JSON.parse(recorded[0].body)).toEqual({ ids: [1, 2] });
    });

    it('delivers a chunked POST body and does not forward transfer-encoding', async () => {
      await send('POST', '/api/tasks', {
        headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
        chunks: ['{"title":', '"chunked"}'],
      });

      // The precondition: the header really reached the gateway, with no
      // content-length, so the assertion below is not vacuous.
      expect(seenByGateway[0]['transfer-encoding']).toBe('chunked');
      expect(seenByGateway[0]).not.toHaveProperty('content-length');

      expect(JSON.parse(recorded[0].body)).toEqual({ title: 'chunked' });
      expect(recorded[0].headers).not.toHaveProperty('transfer-encoding');
      expect(recorded[0].headers['content-length']).toBe(String(Buffer.byteLength('{"title":"chunked"}')));
    });
  });

  // The gateway hands the query to the HTTP client exactly as received, but
  // axios builds the request with the WHATWG URL parser, which normalises it
  // on the wire. These are the bytes the downstream really receives.
  describe('query string on the wire', () => {
    it.each([
      ["?q=it's&x=%2F", '?q=it%27s&x=%2F'], // a quote is percent-encoded by the client
      ['?a=1&a=2', '?a=1&a=2'], // repeated keys and their order are kept
      ['?q=%zz', '?q=%zz'], // a malformed escape is not rejected or decoded
      ['?next=/../y&z=a%20b+c', '?next=/../y&z=a%20b+c'],
      ['?', ''], // a lone question mark is dropped by the client
      ['?a=b#z', '?a=b%23z'], // a raw # is not a fragment here: it is encoded like in the path
      ['?a=b%23z#', '?a=b%23z%23'],
    ])('%s arrives as %s', async (sent, arrives) => {
      await send('GET', `/api/tasks/x${sent}`);

      expect(recorded[0].url).toBe(`/tasks/x${arrives}`);
    });
  });

  describe('retry-after on an unavailable downstream', () => {
    it('relays retry-after with a 503', async () => {
      const res = await send('GET', '/api/tasks/unavailable');

      expect(res.status).toBe(503);
      expect(JSON.parse(res.body)).toEqual({ message: 'down for maintenance' });
      expect(res.headers['retry-after']).toBe('30');
    });

    it('adds no retry-after when the downstream sent none', async () => {
      const res = await send('GET', '/api/tasks/unavailable-no-hint');

      expect(res.status).toBe(503);
      expect(res.headers).not.toHaveProperty('retry-after');
    });

    it('does not copy retry-after from a downstream answer that is not 502, 503 or 504', async () => {
      const res = await send('GET', '/api/tasks/fine');

      expect(res.status).toBe(200);
      expect(res.headers).not.toHaveProperty('retry-after');
    });
  });
});
