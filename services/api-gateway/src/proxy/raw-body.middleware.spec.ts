import { EventEmitter } from 'events';
import * as http from 'http';
import { AddressInfo, Socket } from 'net';
import { rawBody } from './raw-body.middleware';

/**
 * The middleware on a bare node:http server, so every case runs over a real
 * socket: aborts, stream errors, oversized bodies and stalled uploads.
 */
describe('rawBody middleware', () => {
  let server: http.Server;
  let port: number;
  let options: Parameters<typeof rawBody>[0];
  /** What reached the handler behind the middleware. */
  let nextCalls: { err?: unknown; body?: Buffer }[];
  let requests: http.IncomingMessage[];
  let responses: http.ServerResponse[];
  let sockets: Socket[];
  let uncaught: unknown[];
  const onUncaught = (err: unknown) => uncaught.push(err);

  beforeEach(async () => {
    options = {};
    nextCalls = [];
    requests = [];
    responses = [];
    sockets = [];
    uncaught = [];
    process.on('uncaughtException', onUncaught);
    server = http.createServer((req, res) => {
      requests.push(req);
      responses.push(res);
      rawBody(options)(req as any, res as any, (err?: unknown) => {
        nextCalls.push({ err, body: (req as any).body });
        res.end('ok');
      });
    });
    server.on('connection', (socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    process.off('uncaughtException', onUncaught);
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => server.close(resolve));
  });

  const until = async (condition: () => boolean, ms = 3000) => {
    const deadline = Date.now() + ms;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('condition not met in time');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  /** Sends a request; `write` drives the body. Resolves with the answer, or the socket error. */
  function send(
    headers: http.OutgoingHttpHeaders,
    write: (req: http.ClientRequest) => void,
  ): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders } | { error: NodeJS.ErrnoException }> {
    return new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/', headers, agent: false }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      req.on('error', (error) => resolve({ error }));
      write(req);
    });
  }

  it('hands a complete body to the next handler once', async () => {
    const res = await send({ 'content-length': 5 }, (req) => req.end('hello'));

    expect(res).toEqual(expect.objectContaining({ status: 200, body: 'ok' }));
    expect(nextCalls).toHaveLength(1);
    expect(nextCalls[0].body?.toString()).toBe('hello');
  });

  it('leaves req.body unset for a request without a body', async () => {
    await send({}, (req) => req.end());

    expect(nextCalls).toHaveLength(1);
    expect(nextCalls[0].body).toBeUndefined();
  });

  describe('body over the limit', () => {
    // Behaviour: answer 413 at once, then read and discard up to twice the
    // limit so the client can finish sending and read the answer on a
    // connection that stays usable. Past that the socket is closed, and a
    // client still sending may see a reset instead of the 413.
    beforeEach(() => {
      options = { limit: 1000 };
    });

    it('answers 413 and drains an announced body that is within twice the limit', async () => {
      const res = (await send({ 'content-length': 1500, connection: 'keep-alive' }, (req) => req.end(Buffer.alloc(1500, 0x61)))) as {
        status: number;
        headers: http.IncomingHttpHeaders;
      };

      expect(res.status).toBe(413);
      expect(res.headers.connection).not.toBe('close');
      expect(requests[0].readableEnded).toBe(true);
      expect(nextCalls).toHaveLength(0);
    });

    it('answers 413 and drains a chunked body that is within twice the limit', async () => {
      const res = (await send({ 'transfer-encoding': 'chunked' }, (req) => {
        req.write(Buffer.alloc(700, 0x61));
        req.write(Buffer.alloc(700, 0x61));
        req.end(Buffer.alloc(100, 0x61));
      })) as { status: number };

      expect(res.status).toBe(413);
      expect(requests[0].readableEnded).toBe(true);
      expect(nextCalls).toHaveLength(0);
    });

    it('drains a body of exactly twice the limit and keeps the connection', async () => {
      const res = (await send({ 'content-length': 2000, connection: 'keep-alive' }, (req) => req.end(Buffer.alloc(2000, 0x61)))) as {
        status: number;
        headers: http.IncomingHttpHeaders;
      };

      expect(res.status).toBe(413);
      expect(res.headers.connection).not.toBe('close');
      expect(requests[0].readableEnded).toBe(true);
      expect(nextCalls).toHaveLength(0);
    });

    it('drains a chunked body of exactly twice the limit', async () => {
      const res = (await send({ 'transfer-encoding': 'chunked', connection: 'keep-alive' }, (req) => {
        req.write(Buffer.alloc(1000, 0x61));
        req.end(Buffer.alloc(1000, 0x61));
      })) as { status: number; headers: http.IncomingHttpHeaders };

      expect(res.status).toBe(413);
      expect(res.headers.connection).not.toBe('close');
      expect(requests[0].readableEnded).toBe(true);
    });

    it('closes the socket for a chunked body one byte past twice the limit', async () => {
      const result = await send({ 'transfer-encoding': 'chunked', connection: 'keep-alive' }, (req) => {
        req.write(Buffer.alloc(1000, 0x61));
        req.write(Buffer.alloc(1001, 0x61));
        req.on('error', () => undefined);
      });

      expect('status' in result ? result.status : 413).toBe(413);
      await until(() => requests[0].destroyed);
      expect(nextCalls).toHaveLength(0);
    });

    it('answers 413 with Connection: close, without draining, when the announced length is past twice the limit', async () => {
      // Announces 2001 bytes but sends 100: the answer must not wait for more.
      const res = (await send({ 'content-length': 2001, connection: 'keep-alive' }, (req) => req.write(Buffer.alloc(100, 0x61)))) as {
        status: number;
        headers: http.IncomingHttpHeaders;
      };

      expect(res.status).toBe(413);
      expect(res.headers.connection).toBe('close');
      // Not draining: no body reader is attached once the 413 is out.
      expect(requests[0].listenerCount('data')).toBe(0);
      // The server really hangs up.
      await until(() => sockets[0].destroyed);
      expect(nextCalls).toHaveLength(0);
      expect(uncaught).toEqual([]);
    });

    it('closes the socket once more than twice the limit has been sent', async () => {
      const result = await send({ 'transfer-encoding': 'chunked', connection: 'keep-alive' }, (req) => {
        const timer = setInterval(() => req.write(Buffer.alloc(500, 0x61)), 5);
        req.on('error', () => clearInterval(timer));
        req.on('close', () => clearInterval(timer));
      });

      // The client saw either the 413 or a reset, never a forwarded body.
      expect('status' in result ? result.status : 413).toBe(413);
      await until(() => requests[0].destroyed);
      expect(nextCalls).toHaveLength(0);
      expect(uncaught).toEqual([]);
    });
  });

  describe('stalled upload', () => {
    beforeEach(() => {
      options = { idleTimeoutMs: 150 };
    });

    it('answers 408 and closes when content-length announces more than is ever sent', async () => {
      // Announces 1000 bytes, sends 1, then goes quiet.
      const res = (await send({ 'content-length': 1000 }, (req) => req.write('x'))) as {
        status: number;
        headers: http.IncomingHttpHeaders;
      };

      expect(res.status).toBe(408);
      expect(res.headers.connection).toBe('close');
      expect(nextCalls).toHaveLength(0);
      expect(uncaught).toEqual([]);
    }, 4000);

    it('answers 408 when the client sends nothing at all', async () => {
      const res = (await send({ 'content-length': 10 }, (req) => req.flushHeaders())) as { status: number };

      expect(res.status).toBe(408);
      expect(nextCalls).toHaveLength(0);
    }, 4000);

    it('does not time out a slow body that keeps making progress', async () => {
      // Writes 200 ms apart against a 600 ms idle timeout: a 400 ms margin, so a
      // busy parallel worker cannot make a healthy upload look stalled.
      options = { idleTimeoutMs: 600 };
      const started = Date.now();
      const res = (await send({ 'content-length': 10 }, (req) => {
        let sent = 0;
        const timer = setInterval(() => {
          req.write('ab');
          if (++sent === 5) {
            clearInterval(timer);
            req.end();
          }
        }, 200);
      })) as { status: number };

      // About 1000 ms in total, past one idle period, but never idle for 600 ms.
      expect(res.status).toBe(200);
      expect(Date.now() - started).toBeGreaterThan(600);
      expect(nextCalls[0].body?.toString()).toBe('ababababab');
    }, 5000);

    it('answers 408 at the absolute deadline for a client that trickles bytes inside the idle window', async () => {
      // A byte every 100 ms never idles for 400 ms, so only the total
      // deadline of 700 ms can stop it.
      options = { idleTimeoutMs: 400, deadlineMs: 700 };
      const started = Date.now();
      let timer: NodeJS.Timeout | undefined;
      const res = (await send({ 'content-length': 100000 }, (req) => {
        timer = setInterval(() => req.write('x'), 100);
        req.on('error', () => clearInterval(timer));
        req.on('close', () => clearInterval(timer));
      })) as { status: number; headers: http.IncomingHttpHeaders };
      clearInterval(timer);

      expect(res.status).toBe(408);
      expect(res.headers.connection).toBe('close');
      expect(Date.now() - started).toBeGreaterThanOrEqual(600);
      expect(nextCalls).toHaveLength(0);
      expect(uncaught).toEqual([]);
    }, 4000);

    it('closes the socket of an oversized upload that stalls while being drained', async () => {
      options = { limit: 1000, idleTimeoutMs: 150 };
      const result = await send({ 'content-length': 1500, connection: 'keep-alive' }, (req) =>
        req.write(Buffer.alloc(1200, 0x61)),
      );
      expect('status' in result ? result.status : 413).toBe(413);

      await until(() => requests[0].destroyed);
      expect(nextCalls).toHaveLength(0);
    }, 4000);
  });

  describe('client that disconnects mid-body', () => {
    it('does not call next, raises no error and leaves the server usable', async () => {
      const result = send({ 'content-length': 100 }, (req) => {
        req.write('0123456789');
        setTimeout(() => req.destroy(), 50);
      });
      await result;
      await until(() => requests[0].destroyed || requests[0].readableAborted);
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(nextCalls).toHaveLength(0);
      expect(uncaught).toEqual([]);
      expect(responses[0].writableEnded).toBe(false);

      const again = await send({ 'content-length': 2 }, (req) => req.end('ok'));
      expect(again).toEqual(expect.objectContaining({ status: 200, body: 'ok' }));
      expect(nextCalls).toHaveLength(1);
    });
  });

  describe('stream error mid-body', () => {
    it('answers 400 once and does not call next', async () => {
      const result = send({ 'content-length': 100 }, (req) => req.write('0123456789'));
      await until(() => requests.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 50));

      requests[0].emit('error', new Error('socket exploded'));
      const res = (await result) as { status: number; body: string };

      expect(res.status).toBe(400);
      expect(nextCalls).toHaveLength(0);
      // A second error, or the end of the body, must not settle it again.
      requests[0].emit('error', new Error('again'));
      expect(nextCalls).toHaveLength(0);
      expect(uncaught).toEqual([]);
    });

    it('answers nothing more and does not call next for an error while an oversized body is drained', async () => {
      options = { limit: 1000 };
      // Announces 1500 but sends 1200: the 413 is out and the drain is still reading.
      const result = send({ 'content-length': 1500, connection: 'keep-alive' }, (req) => req.write(Buffer.alloc(1200, 0x61)));
      await until(() => responses.length === 1 && responses[0].writableEnded);

      requests[0].emit('error', new Error('during the drain'));

      const res = (await result) as { status: number; body: string };
      expect(res.status).toBe(413);
      expect(responses[0].statusCode).toBe(413);
      expect(requests[0].listenerCount('data')).toBe(0);
      expect(requests[0].listenerCount('error')).toBeGreaterThan(0);
      expect(nextCalls).toHaveLength(0);
      expect(uncaught).toEqual([]);
    });
  });
});

/**
 * Every way the exchange can settle must leave no timer behind, or a finished
 * request would keep a deadline or idle timer pending for up to 30 s.
 */
describe('rawBody middleware timers', () => {
  const makeReq = (headers: Record<string, string>) => {
    const req: any = new EventEmitter();
    req.headers = headers;
    req.readableEnded = false;
    req.destroy = jest.fn();
    return req;
  };
  const makeRes = () => {
    const res: any = { headersSent: false, writableEnded: false, destroyed: false, socket: { destroyed: false } };
    res.writeHead = jest.fn(() => {
      res.headersSent = true;
    });
    res.end = jest.fn(() => {
      res.writableEnded = true;
    });
    return res;
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('starts an idle and a deadline timer while the body is read', () => {
    rawBody({ limit: 1000 })(makeReq({ 'content-length': '10' }), makeRes(), jest.fn());

    expect(jest.getTimerCount()).toBe(2);
  });

  const paths: [string, Record<string, string>, (req: any, res: any) => void][] = [
    ['a complete body', { 'content-length': '2' }, (req) => (req.emit('data', Buffer.from('ab')), req.emit('end'))],
    ['an idle timeout', { 'content-length': '2' }, () => jest.advanceTimersByTime(200)],
    ['the absolute deadline', { 'content-length': '2' }, (req, res) => {
      // A byte every 90 ms keeps the 100 ms idle timer from ever firing.
      for (let i = 0; i < 5; i++) {
        jest.advanceTimersByTime(90);
        req.emit('data', Buffer.from('x'));
      }
      expect(res.writeHead).not.toHaveBeenCalled();
      // 510 ms: past the 500 ms deadline, but only 60 ms since the last byte,
      // so the idle timer cannot be what answered.
      jest.advanceTimersByTime(60);
      expect(res.writeHead).toHaveBeenCalledWith(408, expect.anything());
    }],
    ['a stream error', { 'content-length': '2' }, (req) => req.emit('error', new Error('boom'))],
    ['a client that left', { 'content-length': '2' }, (req) => req.emit('close')],
    ['a body over the limit that ends', { 'content-length': '20' }, (req) => (req.emit('data', Buffer.alloc(20)), req.emit('end'))],
    ['a body over twice the limit', { 'transfer-encoding': 'chunked' }, (req) => req.emit('data', Buffer.alloc(41))],
    ['an announced length over twice the limit', { 'content-length': '41' }, () => undefined],
  ];

  it.each(paths)('leaves no timer behind after %s', (_name, headers, act) => {
    const req = makeReq(headers);
    const res = makeRes();
    rawBody({ limit: 10, idleTimeoutMs: 100, deadlineMs: 500 })(req, res, jest.fn());

    act(req, res);

    expect(jest.getTimerCount()).toBe(0);
  });

  it('closes the socket at the deadline of an oversized upload that keeps trickling during the drain', () => {
    // 15 bytes announced against a limit of 10: answered 413, then drained.
    const req = makeReq({ 'content-length': '15' });
    const res = makeRes();
    rawBody({ limit: 10, idleTimeoutMs: 100, deadlineMs: 500 })(req, res, jest.fn());
    expect(res.writeHead).toHaveBeenCalledWith(413, expect.anything());

    for (let i = 0; i < 5; i++) {
      jest.advanceTimersByTime(90);
      req.emit('data', Buffer.from('x')); // 5 bytes in 450 ms, never idle
    }
    expect(req.destroy).not.toHaveBeenCalled();
    jest.advanceTimersByTime(60);

    expect(req.destroy).toHaveBeenCalledTimes(1);
    // No second-response assertion: the mock's writeHead sets headersSent, which
    // respond() checks, so a counted writeHead could not fail. req.destroy is the
    // real proof that the drain was cut off at the deadline.
    expect(jest.getTimerCount()).toBe(0);
  });
});
