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

    // Client error classes read from @elastic/transport 8.x (lib/errors.js, Transport.js,
    // Serializer.js). Each one here is infrastructure or the response side, never the event:
    // RequestAbortedError (no abort signal is passed, so it is the response size limit or a
    // dropped socket), ProductNotSupportedError (2xx without x-elastic-product: a proxy or the
    // wrong server at the URL), DeserializationError (the RESPONSE body is not JSON).
    it.each([
      ['ConnectionError'],
      ['TimeoutError'],
      ['NoLivingConnectionsError'],
      ['RequestAbortedError'],
      ['ProductNotSupportedError'],
      ['DeserializationError'],
    ])(
      'rethrows a %s (no status, a real transport fault), so the event is retried',
      async (name) => {
        failWith(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9200'), { name }));

        await expect(operations[op](7)).rejects.toThrow('ECONNREFUSED');
        expect(errorSpy).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['a TypeError', new TypeError("Cannot read properties of undefined (reading 'taskId')")],
      ['a SerializationError', Object.assign(new Error('Converting circular structure to JSON'), { name: 'SerializationError' })],
      ['a ConfigurationError', Object.assign(new Error('Missing node(s) option'), { name: 'ConfigurationError' })],
      ['a plain Error', new Error('something unexpected')],
    ])('skips %s (no status, not a transport fault): logs at error and resolves', async (_label, err) => {
      failWith(err);

      await expect(operations[op](7)).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const line = String(errorSpy.mock.calls[0][0]);
      expect(line).toContain('task-1');
      expect(line).toContain('seq 7');
      expect(line).toContain((err as Error).name);
    });

    it('retries a 400 index_closed_exception (a cluster-state fault, not a bad event)', async () => {
      failWith(esError(400, 'index_closed_exception'));

      await expect(operations[op](7)).rejects.toThrow('es failure');
      expect(errorSpy).not.toHaveBeenCalled();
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

  describe('a 404 on an index write', () => {
    it('is retried on an index write: the index is missing, so the write can succeed once it exists', async () => {
      es.index.mockRejectedValueOnce(esError(404, 'index_not_found_exception'));

      await expect(operations.index(7)).rejects.toThrow('es failure');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('is permanent when the 404 is not about the index (another type)', async () => {
      es.index.mockRejectedValueOnce(esError(404, 'resource_not_found_exception'));

      await expect(operations.index(7)).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it('is still a success on a delete: there is nothing to delete', async () => {
      es.delete.mockRejectedValueOnce(esError(404, 'index_not_found_exception'));

      await expect(operations.delete(7)).resolves.toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
    });
  });
});
