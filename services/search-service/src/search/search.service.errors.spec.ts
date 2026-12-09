import { Logger } from '@nestjs/common';
import { SearchService } from './search.service';

/**
 * The Kafka consumer has no skip or dead-letter handling: a handler that
 * throws makes kafkajs retry the same offset, which stalls the partition. So a
 * failure must throw only when a retry can help (the cluster is down or busy),
 * and be logged and dropped when it cannot (the request itself is rejected).
 */
const esError = (statusCode?: number, type = 'some_exception', message = 'es failure') =>
  Object.assign(new Error(message), statusCode === undefined ? {} : { meta: { statusCode, body: { error: { type } } } });

describe('SearchService failure classification (retry or skip)', () => {
  let es: { index: jest.Mock; delete: jest.Mock; indices: any; cluster: any; search: jest.Mock };
  let service: SearchService;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    es = {
      index: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
      indices: { exists: jest.fn(), create: jest.fn() },
      cluster: { health: jest.fn() },
      search: jest.fn(),
    };
    service = new SearchService(es as any);
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const operations = {
    index: (seq?: number) => service.indexTask('task-1', 'user-1', 'title', 'PENDING', seq),
    delete: (seq?: number) => service.deleteTask('task-1', seq),
  } as const;

  describe.each([['index'], ['delete']] as const)('%s', (op) => {
    const failWith = (err: unknown) => (op === 'index' ? es.index : es.delete).mockRejectedValueOnce(err);

    it.each([[503], [500], [502], [429]])('rethrows a %i, so the event is retried', async (status) => {
      failWith(esError(status));

      await expect(operations[op](7)).rejects.toThrow('es failure');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('rethrows a network error with no status, so the event is retried', async () => {
      failWith(new Error('connect ECONNREFUSED 127.0.0.1:9200'));

      await expect(operations[op](7)).rejects.toThrow('ECONNREFUSED');
    });

    it.each([[401], [403], [408]])(
      'rethrows a %i, which is a configuration or timeout fault, not a bad event',
      async (status) => {
        failWith(esError(status));

        await expect(operations[op](7)).rejects.toThrow('es failure');
      },
    );

    it.each([[400, 'mapper_parsing_exception'], [413, 'content_too_long_exception'], [422, 'unprocessable']])(
      'skips a %i (permanent client error): logs at error with the task id and seq, and resolves',
      async (status, type) => {
        failWith(esError(status, type));

        await expect(operations[op](7)).resolves.toBeUndefined();

        expect(errorSpy).toHaveBeenCalledTimes(1);
        const line = String(errorSpy.mock.calls[0][0]);
        expect(line).toContain('task-1');
        expect(line).toContain('seq 7');
        expect(line).toContain(String(status));
        expect(line).toContain(type);
      },
    );

    it('skips a 409 that is not a version conflict', async () => {
      failWith(esError(409, 'document_already_exists_exception'));

      await expect(operations[op](7)).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('skips a client error on the legacy path too, saying there is no seq', async () => {
      failWith(esError(400, 'mapper_parsing_exception'));

      await expect(operations[op](undefined)).resolves.toBeUndefined();

      expect(String(errorSpy.mock.calls[0][0])).toContain('no seq');
    });
  });
});
