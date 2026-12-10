import { createHmac } from 'crypto';
import axios from 'axios';
import { Job, UnrecoverableError } from 'bullmq';
import { TaskProcessor } from './task.processor';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('TaskProcessor', () => {
  let processor: TaskProcessor;

  beforeEach(() => {
    processor = new TaskProcessor();
    jest.clearAllMocks();
    process.env.NOTIFICATION_SERVICE_URL = 'http://notification-service:4004';
    process.env.SERVICE_JWT_SECRET = 'worker-test-secret-0123456789-abcdefghij';
  });

  afterAll(() => {
    delete process.env.SERVICE_JWT_SECRET;
  });

  /** Checks the HS256 signature and expiry the way a verifier would. */
  const verifyBearer = (authorization: unknown, secret: string) => {
    expect(authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    const [header, payload, signature] = String(authorization).slice('Bearer '.length).split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'HS256',
      typ: 'JWT',
    });
    expect(signature).toBe(createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url'));
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    return claims;
  };

  const makeJob = (name: string, data: Record<string, unknown>) =>
    ({ id: 'job-1', name, data } as unknown as Job);

  it('posts an INFO in-app notification for a task.created job', async () => {
    mockedAxios.post.mockResolvedValue({ data: {} });

    await processor.process(
      makeJob('task.created', { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
    );

    expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    const [url, body] = mockedAxios.post.mock.calls[0];
    expect(url).toBe('http://notification-service:4004/notifications/send');
    expect(body).toEqual(
      expect.objectContaining({
        userId: 'user-1',
        type: 'INFO',
        channel: 'IN_APP',
        subject: 'New Task Created',
        message: expect.stringContaining('Write tests'),
      }),
    );
  });

  it.each(['task.created', 'task.completed'])(
    'authenticates the %s call to the notification service with a JWT',
    async (name) => {
      mockedAxios.post.mockResolvedValue({ data: {} });

      await processor.process(
        makeJob(name, { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
      );

      const config = mockedAxios.post.mock.calls[0][2];
      const claims = verifyBearer(config?.headers?.Authorization, 'worker-test-secret-0123456789-abcdefghij');
      expect(claims.iss).toBe('queue-worker');
      expect(claims.sub).toBe('queue-worker');
      expect(claims.typ).toBe('service');
      expect(claims.aud).toBe('notification-service');
    },
  );

  it('fails the job without calling the notification service when SERVICE_JWT_SECRET is unset', async () => {
    delete process.env.SERVICE_JWT_SECRET;

    await expect(
      processor.process(
        makeJob('task.created', { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
      ),
    ).rejects.toThrow('SERVICE_JWT_SECRET');

    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  it('posts a SUCCESS notification for a task.completed job', async () => {
    mockedAxios.post.mockResolvedValue({ data: {} });

    await processor.process(
      makeJob('task.completed', { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
    );

    const [, body] = mockedAxios.post.mock.calls[0];
    expect(body).toEqual(
      expect.objectContaining({ type: 'SUCCESS', subject: 'Task Completed' }),
    );
  });

  it('does nothing and does not throw for an unrecognized job name', async () => {
    await expect(
      processor.process(makeJob('task.unknown', { userId: 'user-1' })),
    ).resolves.toBeUndefined();

    expect(mockedAxios.post).not.toHaveBeenCalled();
  });

  const networkError = (message = 'notification-service unreachable') =>
    Object.assign(new Error(message), { isAxiosError: true, code: 'ECONNREFUSED' });

  it('rethrows the error so BullMQ retries the job when the notification call fails', async () => {
    const failure = networkError();
    mockedAxios.post.mockRejectedValue(failure);

    await expect(
      processor.process(
        makeJob('task.created', { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
      ),
    ).rejects.toBe(failure);
  });

  it('rethrows the error when the notification call fails for a task.completed job', async () => {
    const failure = networkError();
    mockedAxios.post.mockRejectedValue(failure);

    await expect(
      processor.process(
        makeJob('task.completed', { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
      ),
    ).rejects.toBe(failure);
  });

  describe('event id for the send route', () => {
    const uuid = '0b7e6f0c-3c0e-4e4e-9a53-0b6d6f0f2a10';
    const jobWithId = (name: string, id: unknown) =>
      ({
        id,
        name,
        data: { userId: 'user-1', taskId: 'task-1', title: 'Write tests' },
      }) as unknown as Job;

    it.each(['task.created', 'task.completed'])(
      'sends eventId "queue:<job id>" for a %s job with a relay (UUID) job id',
      async (name) => {
        mockedAxios.post.mockResolvedValue({ data: {} });

        await processor.process(jobWithId(name, uuid));

        const [, body] = mockedAxios.post.mock.calls[0];
        expect(body).toEqual(expect.objectContaining({ eventId: `queue:${uuid}` }));
      },
    );

    it.each([
      ['a numeric BullMQ id', '42'],
      ['a number id', 42],
      ['a non-UUID string id', 'job-1'],
      ['a missing id', undefined],
    ])('omits eventId for %s', async (_label, id) => {
      mockedAxios.post.mockResolvedValue({ data: {} });

      await processor.process(jobWithId('task.created', id));

      const [, body] = mockedAxios.post.mock.calls[0];
      expect(body).not.toHaveProperty('eventId');
    });

    it('sends an identical eventId on every attempt of one job, whatever attemptsMade is', async () => {
      mockedAxios.post.mockResolvedValue({ data: {} });
      const attempt = (attemptsMade: number) =>
        ({
          id: uuid,
          name: 'task.completed',
          attemptsMade,
          data: { userId: 'user-1', taskId: 'task-1', title: 'Write tests' },
        }) as unknown as Job;

      await processor.process(attempt(0));
      await processor.process(attempt(3));

      const ids = mockedAxios.post.mock.calls.map(([, body]) => (body as any).eventId);
      expect(ids).toEqual(['queue:' + uuid, 'queue:' + uuid]);
    });
  });

  describe('request config and message size', () => {
    it.each(['task.created', 'task.completed'])(
      'sets a 10 s timeout on the %s call so a hung connection fails the attempt',
      async (name) => {
        mockedAxios.post.mockResolvedValue({ data: {} });

        await processor.process(
          makeJob(name, { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
        );

        expect(mockedAxios.post.mock.calls[0][2]?.timeout).toBe(10000);
      },
    );

    it.each(['task.created', 'task.completed'])(
      'keeps the %s message within the send route limit of 2000 characters for a huge title',
      async (name) => {
        mockedAxios.post.mockResolvedValue({ data: {} });

        await processor.process(
          makeJob(name, { userId: 'user-1', taskId: 'task-1', title: 'x'.repeat(100000) }),
        );

        const body = mockedAxios.post.mock.calls[0][1] as { message: string };
        expect(body.message.length).toBeLessThanOrEqual(2000);
        expect(body.message).toContain('xxx');
      },
    );

    it('leaves a normal title untouched', async () => {
      mockedAxios.post.mockResolvedValue({ data: {} });

      await processor.process(
        makeJob('task.created', { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
      );

      const body = mockedAxios.post.mock.calls[0][1] as { message: string };
      expect(body.message).toBe('Your task "Write tests" has been created successfully!');
    });
  });

  describe('retry classification through process()', () => {
    const httpError = (status: number, data?: unknown) =>
      Object.assign(new Error('Request failed with status code ' + status), {
        isAxiosError: true,
        response: { status, data },
      });
    const run = (name: string) =>
      processor.process(
        makeJob(name, { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
      );

    it.each(
      ['task.created', 'task.completed'].flatMap((name) =>
        [400, 401, 403, 404, 422].map((status) => [name, status] as const),
      ),
    )('fails the %s job at once with UnrecoverableError on a %i response', async (name, status) => {
      mockedAxios.post.mockRejectedValue(httpError(status));

      const err = await run(name).catch((e) => e);

      expect(err).toBeInstanceOf(UnrecoverableError);
      expect(err.message).toContain(String(status));
    });

    it.each([
      ['a 500 response', httpError(500)],
      ['a 502 response', httpError(502)],
      ['a 503 response', httpError(503)],
      ['a 408 response', httpError(408)],
      ['a 429 response', httpError(429)],
      ['a network error with no response', networkError('connect ECONNREFUSED')],
      [
        'a timeout with no response',
        Object.assign(new Error('timeout of 10000ms exceeded'), {
          isAxiosError: true,
          code: 'ECONNABORTED',
        }),
      ],
    ])('rethrows %s unchanged so BullMQ retries', async (_label, failure) => {
      mockedAxios.post.mockRejectedValue(failure);

      const err = await run('task.created').catch((e) => e);

      expect(err).toBe(failure);
      expect(err).not.toBeInstanceOf(UnrecoverableError);
    });

    it('includes the response reason in the UnrecoverableError message', async () => {
      mockedAxios.post.mockRejectedValue(
        httpError(400, { message: ['message must be shorter than 2000 characters'] }),
      );

      const err = await run('task.created').catch((e) => e);

      expect(err).toBeInstanceOf(UnrecoverableError);
      expect(err.message).toContain('message must be shorter than 2000 characters');
    });

    it('caps the response reason in the message at 200 characters', async () => {
      mockedAxios.post.mockRejectedValue(httpError(400, { message: 'r'.repeat(5000) }));

      const err = await run('task.created').catch((e) => e);

      expect(err).toBeInstanceOf(UnrecoverableError);
      expect(err.message).toContain('r'.repeat(150));
      expect(err.message).not.toContain('r'.repeat(250));
    });

    it.each(['ERR_INVALID_URL', 'ERR_BAD_OPTION', 'ERR_BAD_OPTION_VALUE'])(
      'fails at once on the request-building error %s, which no retry can fix',
      async (code) => {
        const failure = Object.assign(new Error('Invalid URL'), { isAxiosError: true, code });
        mockedAxios.post.mockRejectedValue(failure);

        const err = await run('task.created').catch((e) => e);

        expect(err).toBeInstanceOf(UnrecoverableError);
        expect(err.message).toContain(code);
      },
    );

    it.each([
      ['an empty message', { message: '', error: 'Bad Request' }],
      ['an object message', { message: { field: 'userId' }, error: 'Bad Request' }],
    ])('falls back to the JSON body when the 4xx response has %s', async (_label, body) => {
      mockedAxios.post.mockRejectedValue(httpError(400, body));

      const err = await run('task.created').catch((e) => e);

      expect(err.message).toContain('Bad Request');
      expect(err.message).not.toContain('[object Object]');
    });

    it('joins an array of object messages as JSON, not [object Object]', async () => {
      mockedAxios.post.mockRejectedValue(httpError(400, { message: [{ field: 'userId' }] }));

      const err = await run('task.created').catch((e) => e);

      expect(err.message).toContain('{"field":"userId"}');
      expect(err.message).not.toContain('[object Object]');
    });

    it('keeps the cause non-enumerable, like a native cause', async () => {
      mockedAxios.post.mockRejectedValue(new TypeError('x is not a function'));

      const err = await run('task.created').catch((e) => e);

      expect(Object.keys(err)).not.toContain('cause');
      expect(err.cause).toBeInstanceOf(TypeError);
    });

    it('logs only the message of an HTTP failure, not its stack', async () => {
      const failure = httpError(503);
      mockedAxios.post.mockRejectedValue(failure);
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);

      try {
        await run('task.created').catch((e) => e);

        const text = logged.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
        expect(text).toContain('Request failed with status code 503');
        expect(text).not.toContain(String(failure.stack));
      } finally {
        logged.mockRestore();
      }
    });

    it('still builds a message when the 4xx response has no body', async () => {
      mockedAxios.post.mockRejectedValue(httpError(403));

      const err = await run('task.created').catch((e) => e);

      expect(err).toBeInstanceOf(UnrecoverableError);
      expect(err.message).toContain('403');
      expect(err.message).not.toContain('reason:');
    });

    it('collapses newlines and runs of whitespace in a string response body to single spaces', async () => {
      mockedAxios.post.mockRejectedValue(httpError(400, 'line one\nline two\r\n\tline   three\n'));

      const err = await run('task.created').catch((e) => e);

      expect(err).toBeInstanceOf(UnrecoverableError);
      expect(err.message).toContain('reason: line one line two line three');
      expect(err.message).not.toMatch(/[\r\n\t]/);
    });

    it('joins an array message of the response with "; "', async () => {
      mockedAxios.post.mockRejectedValue(httpError(400, { message: ['userId must be a string', 'message is too long'] }));

      const err = await run('task.created').catch((e) => e);

      expect(err.message).toContain('reason: userId must be a string; message is too long');
    });

    it('falls back to the JSON body when the response has no message field', async () => {
      mockedAxios.post.mockRejectedValue(httpError(400, { error: 'Bad Request', statusCode: 400 }));

      const err = await run('task.created').catch((e) => e);

      expect(err.message).toContain('"error":"Bad Request"');
    });

    it.each(['task.created', 'task.completed'])(
      'fails the %s job at once with UnrecoverableError when job.data is null',
      async (name) => {
        const job = { id: 'job-1', name, data: null } as unknown as Job;

        const err = await processor.process(job).catch((e) => e);

        expect(err).toBeInstanceOf(UnrecoverableError);
        expect(mockedAxios.post).not.toHaveBeenCalled();
      },
    );

    it('fails at once with UnrecoverableError on a non-axios error, such as a missing SERVICE_JWT_SECRET', async () => {
      delete process.env.SERVICE_JWT_SECRET;

      const err = await run('task.created').catch((e) => e);

      expect(err).toBeInstanceOf(UnrecoverableError);
      expect(err.message).toContain('SERVICE_JWT_SECRET');
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('wraps any other non-axios error as a non-HTTP UnrecoverableError that keeps the original as cause', async () => {
      const original = new TypeError('x is not a function');
      mockedAxios.post.mockRejectedValue(original);

      const err = await run('task.completed').catch((e) => e);

      expect(err).toBeInstanceOf(UnrecoverableError);
      expect(err.message).toContain('non-HTTP error');
      expect(err.message).not.toContain('outside the notification call');
      expect(err.message).toContain('x is not a function');
      expect(err.cause).toBe(original);
    });

    it('logs the stack of a failed call, not only its message', async () => {
      const original = new TypeError('x is not a function');
      mockedAxios.post.mockRejectedValue(original);
      const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);

      try {
        await run('task.created').catch((e) => e);

        const text = logged.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
        expect(text).toContain(String(original.stack));
      } finally {
        logged.mockRestore();
      }
    });
  });
});
