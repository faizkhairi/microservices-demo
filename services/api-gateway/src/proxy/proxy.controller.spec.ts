import { BadRequestException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { HttpService } from '@nestjs/axios';
import { Request, Response } from 'express';
import { Observable, of, throwError } from 'rxjs';
import { ProxyController } from './proxy.controller';
import { ProxyModule } from './proxy.module';
import { BREAKER_TIMEOUT_MS, CircuitBreakerService } from './circuit-breaker.service';
import { HealthController } from '../health/health.controller';
import { HealthModule } from '../health/health.module';

type RequestMock = jest.Mock<ReturnType<HttpService['request']>>;

function makeReq(
  url: string,
  method = 'GET',
  subPath?: string,
  headers: Record<string, string> = { host: 'gateway', authorization: 'Bearer t' },
  body: unknown = undefined,
): Request {
  return {
    method,
    url,
    originalUrl: url,
    params: subPath === undefined ? {} : { 0: subPath },
    headers,
    body,
  } as unknown as Request;
}

function makeRes() {
  const res = { status: jest.fn(), json: jest.fn(), setHeader: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
}

const reply = (status: number, data: unknown = { ok: true }) =>
  of({ status, data } as any);

describe('ProxyController circuit breaking', () => {
  let request: RequestMock;
  let breaker: CircuitBreakerService;
  let controller: ProxyController;

  const call = async (
    method: 'proxyTasks' | 'proxyUsers' | 'proxyAuth' | 'proxyNotifications',
    path = 'list',
  ) => {
    const res = makeRes();
    const prefix = { proxyTasks: 'tasks', proxyUsers: 'users', proxyAuth: 'auth', proxyNotifications: 'notifications' }[method];
    await controller[method](
      makeReq(`/api/${prefix}/${path}?a=1`, 'GET', path),
      res as unknown as Response,
    );
    return res;
  };

  beforeEach(() => {
    request = jest.fn() as RequestMock;
    breaker = new CircuitBreakerService();
    controller = new ProxyController({ request } as unknown as HttpService, breaker);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('forwards the request and relays the downstream status and body', async () => {
    request.mockReturnValue(reply(200, { id: 1 }));

    const res = await call('proxyTasks', 'abc');

    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        url: 'http://task-service:4003/tasks/abc?a=1',
        headers: { authorization: 'Bearer t' },
      }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ id: 1 });
    expect(breaker.getStates()).toEqual([
      expect.objectContaining({ name: 'task-service', state: 'closed' }),
    ]);
  });

  it('gives the downstream request a timeout just under the breaker timeout', async () => {
    request.mockReturnValue(reply(200));

    await call('proxyTasks');

    // The breaker gives up after 5000 ms; axios must abort first so the
    // request is cancelled instead of left running.
    expect(request.mock.calls[0][0].timeout).toBe(4500);
  });

  it('gives each downstream request its own absolute deadline signal', async () => {
    request.mockReturnValue(reply(200));

    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    try {
      await call('proxyTasks');
      await call('proxyTasks');

      // One signal per request, each created with the client deadline: 500 ms
      // under the breaker, so the abort wins the race against the breaker.
      expect(timeoutSpy).toHaveBeenCalledTimes(2);
      expect(timeoutSpy).toHaveBeenNthCalledWith(1, BREAKER_TIMEOUT_MS - 500);
      expect(timeoutSpy).toHaveBeenNthCalledWith(2, BREAKER_TIMEOUT_MS - 500);
    } finally {
      timeoutSpy.mockRestore();
    }

    const [first, second] = request.mock.calls.map((c) => c[0].signal);
    expect(first).toBeInstanceOf(AbortSignal);
    expect(second).toBeInstanceOf(AbortSignal);
    expect(first).not.toBe(second);
    expect(first!.aborted).toBe(false);
  });

  it('does not forward hop-by-hop headers or the client content-length', async () => {
    request.mockReturnValue(reply(200));
    const res = makeRes();

    await controller.proxyTasks(
      makeReq('/api/tasks/abc', 'POST', 'abc', {
        host: 'gateway',
        connection: 'keep-alive, x-private',
        'keep-alive': 'timeout=5',
        'proxy-authenticate': 'Basic',
        'proxy-authorization': 'Basic abc',
        te: 'trailers',
        trailer: 'x-sum',
        'transfer-encoding': 'chunked',
        upgrade: 'websocket',
        'content-length': '999',
        'x-private': 'named by the connection header',
        authorization: 'Bearer t',
        'content-type': 'application/json',
        'x-request-id': 'r1',
      }),
      res as unknown as Response,
    );

    expect(request.mock.calls[0][0].headers).toEqual({
      authorization: 'Bearer t',
      'content-type': 'application/json',
      'x-request-id': 'r1',
    });
  });

  describe('request body', () => {
    const json = { host: 'gateway', 'content-type': 'application/json' };

    it.each(['GET', 'HEAD', 'OPTIONS'])('sends no data on a %s even when a body is present', async (method) => {
      request.mockReturnValue(reply(200));

      await controller.proxyTasks(
        makeReq('/api/tasks/a', method, 'a', { ...json, 'content-length': '2' }, Buffer.from('{}')),
        makeRes() as unknown as Response,
      );

      expect(request.mock.calls[0][0].data).toBeUndefined();
    });

    it('sends no data when the request had no body (parser leaves {})', async () => {
      request.mockReturnValue(reply(200));

      await controller.proxyTasks(
        makeReq('/api/tasks/a', 'DELETE', 'a', { host: 'gateway' }, {}),
        makeRes() as unknown as Response,
      );

      expect(request.mock.calls[0][0].data).toBeUndefined();
    });

    it('sends no data for content-length 0', async () => {
      request.mockReturnValue(reply(200));

      await controller.proxyTasks(
        makeReq('/api/tasks', 'POST', undefined, { ...json, 'content-length': '0' }, Buffer.alloc(0)),
        makeRes() as unknown as Response,
      );

      expect(request.mock.calls[0][0].data).toBeUndefined();
    });

    it.each([
      ['content-length', { 'content-length': '14' }],
      ['transfer-encoding', { 'transfer-encoding': 'chunked' }],
    ])('sends the parsed body when the request announced one by %s', async (_name, extra) => {
      request.mockReturnValue(reply(200));

      await controller.proxyTasks(
        makeReq('/api/tasks', 'POST', undefined, { ...json, ...extra }, Buffer.from('{"title":"x"}')),
        makeRes() as unknown as Response,
      );

      expect(request.mock.calls[0][0].data).toEqual(Buffer.from('{"title":"x"}'));
    });
  });

  describe('request target', () => {
    it('answers 400 for a malformed percent escape reaching the controller directly', async () => {
      // Express 4 rejects "%zz" before routing, so the HTTP test cannot show
      // that the controller itself refuses it.
      await expect(
        controller.proxyTasks(makeReq('/api/tasks/%zz'), makeRes() as unknown as Response),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(request).not.toHaveBeenCalled();
    });

    it('takes pathname and query from an absolute-form target', async () => {
      request.mockReturnValue(reply(200));

      await controller.proxyTasks(
        makeReq('http://gateway.invalid:3000/api/tasks/a%2Fb/c?x=1&y=%2F'),
        makeRes() as unknown as Response,
      );

      expect(request.mock.calls[0][0].url).toBe('http://task-service:4003/tasks/a%2Fb/c?x=1&y=%2F');
    });

    it.each([
      'http://h%zz/api/tasks/a',
      'http://h%2e%2e/api/tasks/a',
      'http://user:p%zz@h:99/api/tasks/a',
      'HTTP://GATEWAY.INVALID:3000/api/tasks/a',
    ])('ignores the authority of the absolute-form target %s', async (target) => {
      request.mockReturnValue(reply(200));

      await controller.proxyTasks(makeReq(target), makeRes() as unknown as Response);

      expect(request.mock.calls[0][0].url).toBe('http://task-service:4003/tasks/a');
    });

    it('keeps a literal backslash or hash inside its segment, as it was before the URL parser', async () => {
      request.mockReturnValue(reply(200));

      // The URL parser would read a backslash as "/" and "#" as a fragment.
      await controller.proxyTasks(makeReq('/api/tasks/a\\b/c#d'), makeRes() as unknown as Response);
      await controller.proxyTasks(makeReq('/api/tasks/a\\..\\b'), makeRes() as unknown as Response);

      expect(request.mock.calls.map((c) => c[0].url)).toEqual([
        'http://task-service:4003/tasks/a%5Cb/c%23d',
        'http://task-service:4003/tasks/a%5C..%5Cb',
      ]);
    });

    it.each([
      'http://gateway.invalid/api/tasks/a/../b',
      'http://gateway.invalid/api/tasks/%2e%2e/b',
      '//evil.invalid/api/tasks/a',
      'http://gateway.invalid/other/api/tasks',
      'api/tasks/a',
    ])('refuses %s with a 400 instead of building a path', async (target) => {
      await expect(
        controller.proxyTasks(makeReq(target), makeRes() as unknown as Response),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(request).not.toHaveBeenCalled();
    });
  });

  describe('retry-after', () => {
    const withRetryAfter = (status: number, value: string) =>
      of({ status, data: { message: 'x' }, headers: { 'retry-after': value } } as any);

    it.each([502, 503, 504])('copies retry-after onto a relayed %i', async (status) => {
      request.mockReturnValue(withRetryAfter(status, '120'));
      const res = await call('proxyTasks');

      expect(res.status).toHaveBeenCalledWith(status);
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '120');
    });

    it('sets no header when the downstream sent none', async () => {
      request.mockReturnValue(reply(503));
      const res = await call('proxyTasks');

      expect(res.setHeader).not.toHaveBeenCalled();
    });

    it('does not copy retry-after from other statuses', async () => {
      request.mockReturnValue(withRetryAfter(429, '5'));
      const res = await call('proxyTasks');

      expect(res.status).toHaveBeenCalledWith(429);
      expect(res.setHeader).not.toHaveBeenCalled();
    });

    it('sets the breaker reset time (30 s) on the open-circuit fallback 503, not the downstream value', async () => {
      request.mockReturnValue(withRetryAfter(502, '7'));
      for (let i = 0; i < 10; i++) await call('proxyTasks');
      const res = await call('proxyTasks');

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ circuit: 'open' }));
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '30');
    });

    describe('seconds left until the breaker lets a probe through', () => {
      const trip = async () => {
        request.mockReturnValue(reply(502));
        for (let i = 0; i < 10; i++) await call('proxyTasks');
      };
      const retryAfter = async () => {
        const res = await call('proxyTasks');
        expect(res.status).toHaveBeenCalledWith(503);
        return res.setHeader.mock.calls.find(([name]) => name === 'Retry-After')?.[1];
      };

      it('counts down from the reset timeout and never drops below 1', async () => {
        jest.useFakeTimers();
        await trip();

        expect(await retryAfter()).toBe('30');
        await jest.advanceTimersByTimeAsync(10_000);
        expect(await retryAfter()).toBe('20');
        await jest.advanceTimersByTimeAsync(1_001); // 18.999 s left
        expect(await retryAfter()).toBe('19');
        await jest.advanceTimersByTimeAsync(18_499); // 0.5 s left
        expect(await retryAfter()).toBe('1');
      });

      it('says 1, not zero or negative, when the circuit is still open past the reset time', async () => {
        await trip();
        expect(breaker.getStates()[0].state).toBe('open');
        // The reset timer has not fired yet, but the clock is already past it.
        const now = Date.now();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 31_000);
        try {
          expect(await retryAfter()).toBe('1');
        } finally {
          clock.mockRestore();
        }
      });

      it('says 1 while a half-open probe is in flight', async () => {
        jest.useFakeTimers();
        await trip();
        await jest.advanceTimersByTimeAsync(30_001);
        expect(breaker.getStates()[0].state).toBe('halfOpen');

        // The first call is the probe and stays pending; the next is rejected.
        request.mockReturnValue(new Observable(() => undefined));
        const probe = call('proxyTasks');
        await jest.advanceTimersByTimeAsync(10);

        expect(await retryAfter()).toBe('1');

        await jest.advanceTimersByTimeAsync(5_001); // the breaker timeout ends the probe
        await probe;
      });

      it('restarts the countdown when a failed probe reopens the circuit', async () => {
        jest.useFakeTimers();
        await trip();
        await jest.advanceTimersByTimeAsync(30_001);
        await call('proxyTasks'); // the probe answers 502 again

        expect(breaker.getStates()[0].state).toBe('open');
        expect(await retryAfter()).toBe('30');
      });
    });

    it('sets it on the call that trips the circuit too, but not while the circuit is closed', async () => {
      request.mockImplementation(() => {
        throw new Error('connect ECONNREFUSED');
      });
      for (let i = 0; i < 9; i++) {
        const res = await call('proxyUsers');
        expect(res.setHeader).not.toHaveBeenCalled();
      }
      const tripping = await call('proxyUsers');

      expect(tripping.setHeader).toHaveBeenCalledWith('Retry-After', '30');
    });
  });

  it('reports the circuit as open on the very call that trips it', async () => {
    request.mockImplementation(() => {
      throw new Error('connect ECONNREFUSED');
    });

    for (let i = 0; i < 9; i++) {
      const res = await call('proxyUsers');
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ circuit: 'closed' }));
    }
    // opossum opens the circuit before it runs the fallback, so the answer to
    // the tripping call already says so.
    const tripping = await call('proxyUsers');

    expect(tripping.json).toHaveBeenCalledWith(expect.objectContaining({ circuit: 'open' }));
  });

  it('relays 4xx answers without counting them against the circuit', async () => {
    request.mockReturnValue(reply(404, { message: 'not found' }));

    for (let i = 0; i < 6; i++) {
      const res = await call('proxyTasks');
      expect(res.status).toHaveBeenLastCalledWith(404);
      expect(res.json).toHaveBeenLastCalledWith({ message: 'not found' });
    }

    const [state] = breaker.getStates();
    expect(state.state).toBe('closed');
    expect(state.stats.failures).toBe(0);
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('relays a 409 with its status and body unchanged and does not count it as a breaker failure', async () => {
    const body = { statusCode: 409, message: 'Refresh already in progress, retry', error: 'Conflict' };
    request.mockReturnValue(reply(409, body));

    // A busy token family answers 409 to any caller, so twelve of them must
    // not be able to open the circuit for the whole auth service.
    for (let i = 0; i < 12; i++) {
      const res = await call('proxyAuth', 'refresh');
      expect(res.status).toHaveBeenLastCalledWith(409);
      expect(res.json).toHaveBeenLastCalledWith(body);
    }

    const [state] = breaker.getStates();
    expect(state.state).toBe('closed');
    expect(state.stats.failures).toBe(0);
    expect(request).toHaveBeenCalledTimes(12);
  });

  it.each([500, 501, 505])(
    'relays a %i answer without counting it as a breaker failure',
    async (status) => {
      request.mockReturnValue(reply(status, { message: 'app error' }));

      // Any caller can make a downstream answer 500, so twelve of them must
      // not be able to open the circuit for everyone else.
      for (let i = 0; i < 12; i++) {
        const res = await call('proxyTasks');
        expect(res.status).toHaveBeenLastCalledWith(status);
        expect(res.json).toHaveBeenLastCalledWith({ message: 'app error' });
      }

      const [state] = breaker.getStates();
      expect(state.state).toBe('closed');
      expect(state.stats.failures).toBe(0);
      expect(request).toHaveBeenCalledTimes(12);
    },
  );

  it.each([502, 503, 504])(
    'opens after repeated %i answers, still relaying each real answer',
    async (status) => {
      request.mockReturnValue(reply(status, { message: 'boom' }));

      // volumeThreshold is 10 and the error threshold is 50%: the tenth failure trips it.
      for (let i = 0; i < 10; i++) {
        const res = await call('proxyTasks');
        expect(res.status).toHaveBeenLastCalledWith(status);
        expect(res.json).toHaveBeenLastCalledWith({ message: 'boom' });
      }
      expect(breaker.getStates()[0].state).toBe('open');
    },
  );

  it('opens after repeated 502 answers and then short-circuits with a 503', async () => {
    request.mockReturnValue(reply(502, { message: 'boom' }));

    for (let i = 0; i < 10; i++) {
      const res = await call('proxyTasks');
      expect(res.status).toHaveBeenLastCalledWith(502);
    }
    expect(breaker.getStates()[0].state).toBe('open');

    // Now short-circuited: 503 from the fallback and no downstream call.
    request.mockClear();
    const res = await call('proxyTasks');

    expect(request).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 503, circuit: 'open' }),
    );
  });

  it('does not open below the volume threshold', async () => {
    request.mockReturnValue(reply(502));

    for (let i = 0; i < 9; i++) await call('proxyTasks');

    expect(breaker.getStates()[0].state).toBe('closed');
  });

  it('answers 503 for a network failure and counts it towards opening', async () => {
    request.mockImplementation(() => {
      throw new Error('connect ECONNREFUSED');
    });

    for (let i = 0; i < 9; i++) {
      const res = await call('proxyUsers');
      expect(res.status).toHaveBeenLastCalledWith(503);
      // The driver error text must not reach the client.
      expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain('ECONNREFUSED');
    }
    await call('proxyUsers');

    expect(breaker.getStates()[0]).toEqual(
      expect.objectContaining({ name: 'user-service', state: 'open' }),
    );
  });

  it.each([
    ['axios idle timeout', 'ECONNABORTED'],
    ['AbortSignal deadline', 'ERR_CANCELED'],
    ['breaker timeout', 'ETIMEDOUT'],
  ])('answers 504 for a %s and still counts it as a breaker failure', async (_name, code) => {
    request.mockImplementation(() =>
      throwError(() => Object.assign(new Error('timeout of 4500ms exceeded'), { code })),
    );

    for (let i = 0; i < 9; i++) {
      const res = await call('proxyTasks');
      expect(res.status).toHaveBeenLastCalledWith(504);
      expect(res.json).toHaveBeenLastCalledWith(
        expect.objectContaining({ statusCode: 504, error: 'Gateway Timeout' }),
      );
      expect(res.setHeader).not.toHaveBeenCalled();
    }
    const tripping = await call('proxyTasks');

    expect(breaker.getStates()[0].state).toBe('open');
    expect(breaker.getStates()[0].stats.failures).toBe(10);
    // The 504 that trips the circuit hints at the backoff like a tripping 503.
    expect(tripping.status).toHaveBeenCalledWith(504);
    expect(tripping.setHeader).toHaveBeenCalledWith('Retry-After', '30');
  });

  it('answers 503, not 504, for an error that is not a timeout', async () => {
    request.mockImplementation(() =>
      throwError(() => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    );

    const res = await call('proxyTasks');

    expect(res.status).toHaveBeenCalledWith(503);
  });

  it('isolates services: one open circuit does not affect the others', async () => {
    request.mockImplementation(({ url }: { url: string }) =>
      url.includes('/tasks/') ? reply(502) : reply(200, { from: 'users' }),
    );

    for (let i = 0; i < 10; i++) await call('proxyTasks');
    expect(breaker.getStates().find((s) => s.name === 'task-service')?.state).toBe('open');

    const res = await call('proxyUsers');

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ from: 'users' });
    expect(breaker.getStates().find((s) => s.name === 'user-service')?.state).toBe('closed');
  });

  it('keeps one breaker per service for all four routes', async () => {
    request.mockReturnValue(reply(200));

    await call('proxyAuth');
    await call('proxyUsers');
    await call('proxyTasks');
    await call('proxyNotifications');
    await call('proxyTasks');

    expect(breaker.getStates().map((s) => s.name).sort()).toEqual([
      'auth-service',
      'notification-service',
      'task-service',
      'user-service',
    ]);
  });

  it('half-opens after the reset timeout and closes on a successful probe', async () => {
    jest.useFakeTimers();
    request.mockReturnValue(reply(502));
    for (let i = 0; i < 10; i++) await call('proxyTasks');
    expect(breaker.getStates()[0].state).toBe('open');

    // The downstream recovers; the probe is a DIFFERENT request than the one
    // that created the breaker, so the new url must reach the downstream.
    request.mockReset();
    request.mockReturnValue(reply(200, { recovered: true }));
    await jest.advanceTimersByTimeAsync(30_001);
    expect(breaker.getStates()[0].state).toBe('halfOpen');

    const res = await call('proxyTasks', 'probe-path');

    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://task-service:4003/tasks/probe-path?a=1' }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ recovered: true });
    expect(breaker.getStates()[0].state).toBe('closed');
  });

  it('reopens when the half-open probe fails', async () => {
    jest.useFakeTimers();
    request.mockReturnValue(reply(502));
    for (let i = 0; i < 10; i++) await call('proxyTasks');

    await jest.advanceTimersByTimeAsync(30_001);
    const res = await call('proxyTasks');

    expect(res.status).toHaveBeenCalledWith(502);
    expect(breaker.getStates()[0].state).toBe('open');
  });
});

describe('Circuit breaker wiring', () => {
  it('shares one CircuitBreakerService between the proxy and /health/circuit', async () => {
    const request = jest.fn().mockReturnValue(reply(502));
    const moduleRef = await Test.createTestingModule({
      imports: [ProxyModule, HealthModule],
    })
      .overrideProvider(HttpService)
      .useValue({ request })
      .compile();

    const proxy = moduleRef.get(ProxyController);
    const health = moduleRef.get(HealthController);
    const res = makeRes();
    for (let i = 0; i < 10; i++) {
      await proxy.proxyNotifications(makeReq('/api/notifications/x', 'GET', 'x'), res as unknown as Response);
    }

    expect(health.getCircuitStates().circuits).toEqual([
      expect.objectContaining({ name: 'notification-service', state: 'open' }),
    ]);
    await moduleRef.close();
  });
});
