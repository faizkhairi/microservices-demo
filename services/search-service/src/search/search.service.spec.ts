import { Logger } from '@nestjs/common';
import { SearchService } from './search.service';

describe('SearchService', () => {
  let service: SearchService;
  let esService: {
    indices: { exists: jest.Mock; create: jest.Mock };
    index: jest.Mock;
    delete: jest.Mock;
    search: jest.Mock;
    cluster: { health: jest.Mock };
  };

  beforeEach(() => {
    esService = {
      indices: { exists: jest.fn(), create: jest.fn() },
      index: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
      search: jest.fn(),
      cluster: { health: jest.fn() },
    };
    service = new SearchService(esService as any);
  });
  // A failed assertion must not leave a spy installed for the next test.
  afterEach(() => jest.restoreAllMocks());

  describe('search', () => {
    it('builds a multi_match query without a userId filter when none is provided', async () => {
      esService.search.mockResolvedValue({ hits: { total: { value: 2 }, hits: [{ _source: { title: 'a' } }] } });

      await service.search('write tests');

      const call = esService.search.mock.calls[0][0];
      expect(call.query.bool.must).toEqual([
        { multi_match: { query: 'write tests', fields: ['title'] } },
      ]);
    });

    it('scopes the query to a single user when userId is provided', async () => {
      esService.search.mockResolvedValue({ hits: { total: { value: 0 }, hits: [] } });

      await service.search('write tests', 'user-1');

      const call = esService.search.mock.calls[0][0];
      expect(call.query.bool.must).toEqual([
        { multi_match: { query: 'write tests', fields: ['title'] } },
        { term: { userId: 'user-1' } },
      ]);
    });

    it('maps hits to their _source and reads total.value', async () => {
      esService.search.mockResolvedValue({
        hits: {
          total: { value: 3 },
          hits: [{ _source: { taskId: 't1' } }, { _source: { taskId: 't2' } }],
        },
      });

      const result = await service.search('anything');

      expect(result).toEqual({
        total: 3,
        hits: [{ taskId: 't1' }, { taskId: 't2' }],
      });
    });

    it('falls back to 0 total when Elasticsearch omits hits.total', async () => {
      esService.search.mockResolvedValue({ hits: { hits: [] } });

      const result = await service.search('anything');

      expect(result.total).toBe(0);
    });
  });

  describe('deleteTask', () => {
    it('treats a 404 (the task was never indexed) as success', async () => {
      esService.delete.mockRejectedValue(Object.assign(new Error('Not Found'), { meta: { statusCode: 404 } }));

      await expect(service.deleteTask('missing-task')).resolves.toBeUndefined();
    });

    it('rethrows a server error, so the Kafka offset is not committed and the event is retried', async () => {
      esService.delete.mockRejectedValue(Object.assign(new Error('unavailable'), { meta: { statusCode: 503 } }));

      await expect(service.deleteTask('task-1', 4)).rejects.toThrow('unavailable');
    });

    it('rethrows an error with no status, such as a connection failure', async () => {
      esService.delete.mockRejectedValue(Object.assign(new Error('connect ECONNREFUSED'), { name: 'ConnectionError' }));

      await expect(service.deleteTask('task-1')).rejects.toThrow('ECONNREFUSED');
    });

    it('does not treat a 409 that is not a version conflict as a stale write: it is logged at error and skipped', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      esService.delete.mockRejectedValue(
        Object.assign(new Error('conflict'), {
          meta: { statusCode: 409, body: { error: { type: 'some_other_conflict', reason: 'x' } } },
        }),
      );

      await expect(service.deleteTask('task-1', 4)).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('some_other_conflict'));
    });
  });

  describe('onModuleInit / ensureIndex', () => {
    it('creates the tasks index only when it does not already exist', async () => {
      esService.indices.exists.mockResolvedValue(false);

      await service.onModuleInit();

      expect(esService.indices.create).toHaveBeenCalledTimes(1);
      expect(esService.indices.create.mock.calls[0][0].index).toBe('tasks');
    });

    it('does not recreate the index when it already exists', async () => {
      esService.indices.exists.mockResolvedValue(true);

      await service.onModuleInit();

      expect(esService.indices.create).not.toHaveBeenCalled();
    });
  });

  describe('replayed events (at-least-once delivery)', () => {
    it('indexes by task id, so delivering the same event twice overwrites one document', async () => {
      await service.indexTask('task-1', 'user-1', 'Write tests', 'PENDING');
      await service.indexTask('task-1', 'user-1', 'Write tests', 'PENDING');

      const ids = esService.index.mock.calls.map((c) => c[0].id);
      expect(ids).toEqual(['task-1', 'task-1']);
      expect(esService.index.mock.calls[0][0].document).toEqual(
        expect.objectContaining({ taskId: 'task-1', title: 'Write tests', status: 'PENDING' }),
      );
    });

    it('treats a replayed delete as a no-op instead of failing', async () => {
      esService.delete.mockRejectedValue({ meta: { statusCode: 404 } });

      await expect(service.deleteTask('task-1')).resolves.toBeUndefined();
    });
  });
});
