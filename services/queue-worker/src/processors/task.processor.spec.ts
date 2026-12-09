import axios from 'axios';
import { Job } from 'bullmq';
import { TaskProcessor } from './task.processor';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('TaskProcessor', () => {
  let processor: TaskProcessor;

  beforeEach(() => {
    processor = new TaskProcessor();
    jest.clearAllMocks();
    process.env.NOTIFICATION_SERVICE_URL = 'http://notification-service:4004';
  });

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

  it('rethrows the error so BullMQ marks the job failed when the notification call fails', async () => {
    const failure = new Error('notification-service unreachable');
    mockedAxios.post.mockRejectedValue(failure);

    await expect(
      processor.process(
        makeJob('task.created', { userId: 'user-1', taskId: 'task-1', title: 'Write tests' }),
      ),
    ).rejects.toBe(failure);
  });
});
