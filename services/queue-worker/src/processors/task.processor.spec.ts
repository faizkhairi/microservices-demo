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

  it('rethrows the error so BullMQ retries the job when the notification call fails', async () => {
    const failure = new Error('notification-service unreachable');
    mockedAxios.post.mockRejectedValue(failure);

    await expect(
      processor.process(
        makeJob('task.created', { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
      ),
    ).rejects.toBe(failure);
  });

  it('rethrows the error when the notification call fails for a task.completed job', async () => {
    const failure = new Error('notification-service unreachable');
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

    it('sends the same eventId on every attempt of one job', async () => {
      mockedAxios.post.mockResolvedValue({ data: {} });
      const job = jobWithId('task.completed', uuid);

      await processor.process(job);
      await processor.process(job);

      const ids = mockedAxios.post.mock.calls.map(([, body]) => (body as any).eventId);
      expect(ids).toEqual([`queue:${uuid}`, `queue:${uuid}`]);
    });
  });

  describe('retry classification through process()', () => {
    const httpError = (status: number) =>
      Object.assign(new Error(`Request failed with status code ${status}`), {
        response: { status },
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
      ['a network error with no response', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
      ['a timeout with no response', Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED' })],
    ])('rethrows %s unchanged so BullMQ retries', async (_label, failure) => {
      mockedAxios.post.mockRejectedValue(failure);

      const err = await run('task.created').catch((e) => e);

      expect(err).toBe(failure);
      expect(err).not.toBeInstanceOf(UnrecoverableError);
    });

    it('rethrows the missing SERVICE_JWT_SECRET error unchanged', async () => {
      delete process.env.SERVICE_JWT_SECRET;

      const err = await run('task.created').catch((e) => e);

      expect(err).not.toBeInstanceOf(UnrecoverableError);
      expect(err.message).toContain('SERVICE_JWT_SECRET');
    });
  });
});
