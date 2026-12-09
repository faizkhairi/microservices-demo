import { Logger } from '@nestjs/common';
import { SearchService } from './search.service';

const conflict = () => Object.assign(new Error('version_conflict_engine_exception'), { meta: { statusCode: 409 } });
const notFound = () => Object.assign(new Error('not_found'), { meta: { statusCode: 404 } });

/**
 * A small model of Elasticsearch external versioning, so the tests can check
 * what ends up in the index. An index or delete is accepted only when its
 * version is higher than the stored one (a delete leaves a tombstone that
 * keeps its version, until index.gc_deletes); otherwise it is a 409. This is
 * the documented behaviour of version_type "external", not a live Elasticsearch.
 */
const makeFakeEs = () => {
  const docs = new Map<string, { version: number; deleted: boolean; source?: unknown }>();
  const accepts = (id: string, version: number) => {
    const current = docs.get(id);
    return !current || version > current.version;
  };
  return {
    docs,
    indices: { exists: jest.fn(), create: jest.fn() },
    index: jest.fn(async (req: any) => {
      if (req.version_type === 'external') {
        if (!accepts(req.id, req.version)) throw conflict();
        docs.set(req.id, { version: req.version, deleted: false, source: req.document });
      } else {
        docs.set(req.id, { version: (docs.get(req.id)?.version ?? 0) + 1, deleted: false, source: req.document });
      }
      return {};
    }),
    delete: jest.fn(async (req: any) => {
      if (req.version_type === 'external') {
        if (!accepts(req.id, req.version)) throw conflict();
        docs.set(req.id, { version: req.version, deleted: true });
      } else {
        docs.delete(req.id);
      }
      return {};
    }),
    update: jest.fn(),
    search: jest.fn(),
    cluster: { health: jest.fn() },
  };
};

describe('SearchService external versioning (seq)', () => {
  let es: ReturnType<typeof makeFakeEs>;
  let service: SearchService;
  let debugSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    es = makeFakeEs();
    service = new SearchService(es as any);
    debugSpy = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const live = (id: string) => es.docs.get(id);

  describe('indexTask', () => {
    it('indexes with the event seq as an external version', async () => {
      await service.indexTask('task-1', 'user-1', 'Write tests', 'PENDING', 5);

      expect(es.index).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'task-1', version: 5, version_type: 'external' }),
      );
    });

    it('keeps the newer document when an older update arrives late, and treats the 409 as success', async () => {
      await service.indexTask('task-1', 'user-1', 'new title', 'COMPLETED', 10);

      await expect(service.indexTask('task-1', 'user-1', 'old title', 'PENDING', 7)).resolves.toBeUndefined();

      expect((live('task-1')?.source as any).title).toBe('new title');
      expect(live('task-1')?.version).toBe(10);
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('task-1'));
    });

    it('treats a redelivery of the same seq as success without changing the document', async () => {
      await service.indexTask('task-1', 'user-1', 'title', 'PENDING', 4);

      await expect(service.indexTask('task-1', 'user-1', 'title', 'PENDING', 4)).resolves.toBeUndefined();

      expect(live('task-1')?.version).toBe(4);
    });

    it('applies a newer update over an older document', async () => {
      await service.indexTask('task-1', 'user-1', 'v1', 'PENDING', 3);
      await service.indexTask('task-1', 'user-1', 'v2', 'COMPLETED', 8);

      expect((live('task-1')?.source as any).title).toBe('v2');
    });

    it('does not resurrect a deleted task when a late create arrives with a lower seq', async () => {
      await service.indexTask('task-1', 'user-1', 'title', 'PENDING', 5);
      await service.deleteTask('task-1', 12);

      await expect(service.indexTask('task-1', 'user-1', 'title', 'PENDING', 9)).resolves.toBeUndefined();

      expect(live('task-1')).toEqual({ version: 12, deleted: true });
    });

    it('does not resurrect a task that was deleted before it was ever indexed here', async () => {
      await service.deleteTask('task-2', 20);

      await service.indexTask('task-2', 'user-1', 'title', 'PENDING', 15);

      expect(live('task-2')?.deleted).toBe(true);
    });

    it('still rejects on an error that is not a version conflict', async () => {
      es.index.mockRejectedValueOnce(Object.assign(new Error('boom'), { meta: { statusCode: 500 } }));

      await expect(service.indexTask('task-1', 'user-1', 't', 'PENDING', 5)).rejects.toThrow('boom');
    });
  });

  describe('deleteTask', () => {
    it('deletes with the event seq as an external version', async () => {
      await service.deleteTask('task-1', 6);

      expect(es.delete).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'task-1', version: 6, version_type: 'external' }),
      );
    });

    it('treats a 409 on delete as success, logged at debug', async () => {
      es.delete.mockRejectedValueOnce(conflict());

      await expect(service.deleteTask('task-1', 3)).resolves.toBeUndefined();

      expect(debugSpy).toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('treats a 404 on delete as success', async () => {
      es.delete.mockRejectedValueOnce(notFound());

      await expect(service.deleteTask('task-1', 3)).resolves.toBeUndefined();
    });
  });

  describe('events without a seq (sent before the relay added it)', () => {
    it('indexes without version parameters', async () => {
      await service.indexTask('task-1', 'user-1', 'title', 'PENDING');

      const request = es.index.mock.calls[0][0];
      expect(request).not.toHaveProperty('version');
      expect(request).not.toHaveProperty('version_type');
    });

    it('deletes without version parameters', async () => {
      await service.deleteTask('task-1');

      const request = es.delete.mock.calls[0][0];
      expect(request).not.toHaveProperty('version');
      expect(request).not.toHaveProperty('version_type');
    });

    it('logs the legacy path once, not per event', async () => {
      await service.indexTask('task-1', 'user-1', 'a', 'PENDING');
      await service.indexTask('task-2', 'user-1', 'b', 'PENDING');
      await service.deleteTask('task-3');

      const legacy = warnSpy.mock.calls.filter((call) => /seq/i.test(String(call[0])));
      expect(legacy).toHaveLength(1);
    });

    it.each([['5'], [-1], [1.5], [Number.NaN], [null]])('treats seq %p as missing', async (bad) => {
      await service.indexTask('task-1', 'user-1', 'title', 'PENDING', bad as any);

      expect(es.index.mock.calls[0][0]).not.toHaveProperty('version');
    });
  });
});
