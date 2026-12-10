import { of, throwError } from 'rxjs';
import { KAFKA_PRODUCER_CONFIG, KafkaProducerService } from './kafka-producer.service';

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

describe('Kafka producer options', () => {
  // These pin the ordering settings: reverting any of them must turn a test red.
  it('is idempotent, with one request in flight and a bounded retry count', () => {
    expect(KAFKA_PRODUCER_CONFIG).toEqual({
      allowAutoTopicCreation: true,
      idempotent: true,
      maxInFlightRequests: 1,
      retry: { retries: 5 },
    });
  });

  describe('with a faked Kafka client', () => {
    // Undo the fake and the module registry even when an assertion fails, so a
    // red test cannot leak the mock into the specs that follow.
    afterEach(() => {
      jest.dontMock('@nestjs/microservices');
      jest.resetModules();
    });

    it('hands those options to the Kafka client when the module starts', async () => {
      const constructed: any[] = [];
      jest.resetModules();
      jest.doMock('@nestjs/microservices', () => ({
        ClientKafka: class {
          constructor(options: unknown) {
            constructed.push(options);
          }
          connect = jest.fn().mockResolvedValue(undefined);
          close = jest.fn();
        },
      }));
      const { KafkaProducerService: Fresh, KAFKA_PRODUCER_CONFIG: config } = require('./kafka-producer.service');

      await new Fresh().onModuleInit();

      expect(constructed).toHaveLength(1);
      expect(constructed[0].producer).toEqual(config);
      expect(constructed[0].producer).toMatchObject({ idempotent: true, maxInFlightRequests: 1 });
    });
  });
});
