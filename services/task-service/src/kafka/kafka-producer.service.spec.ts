import { of, throwError } from 'rxjs';
import { KafkaProducerService } from './kafka-producer.service';

describe('KafkaProducerService.publish', () => {
  const makeService = (emit: jest.Mock) => {
    const service = new KafkaProducerService();
    (service as any).client = { emit };
    return service;
  };

  it('keys the message by aggregate id and carries the event id in payload and header', async () => {
    const emit = jest.fn().mockReturnValue(of([{ topicName: 'task.created' }]));

    await makeService(emit).publish('task.created', 'task-1', { taskId: 'task-1' }, 'evt-1');

    expect(emit).toHaveBeenCalledWith('task.created', {
      key: 'task-1',
      value: { taskId: 'task-1', eventId: 'evt-1' },
      headers: { 'event-id': 'evt-1' },
    });
  });

  it('rejects when the broker does not acknowledge, so the relay keeps the row', async () => {
    const emit = jest.fn().mockReturnValue(throwError(() => new Error('not connected')));

    await expect(
      makeService(emit).publish('task.created', 'task-1', {}, 'evt-1'),
    ).rejects.toThrow('not connected');
  });

  it('waits for the acknowledgement instead of returning early', async () => {
    let acknowledged = false;
    const emit = jest.fn().mockReturnValue(
      new (require('rxjs').Observable)((sub: any) => {
        setTimeout(() => {
          acknowledged = true;
          sub.next([{}]);
          sub.complete();
        }, 20);
      }),
    );

    await makeService(emit).publish('task.created', 'task-1', {}, 'evt-1');

    expect(acknowledged).toBe(true);
  });
});
