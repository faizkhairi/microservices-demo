import { Logger } from '@nestjs/common';
import { SearchService } from './search.service';

/** The 409 the Elasticsearch client throws: status 409 plus the error body. */
const conflict = (current?: number) =>
  Object.assign(new Error('version_conflict_engine_exception'), {
    meta: {
      statusCode: 409,
      body: {
        error: {
          type: 'version_conflict_engine_exception',
          reason:
            current === undefined
              ? 'version conflict'
              : `[task-1]: version conflict, current version [${current}] is higher or equal to the one provided [1]`,
        },
        status: 409,
      },
    },
  });
/** A 409 that is not a version conflict (for example a create on an existing id). */
const otherConflict = () =>
  Object.assign(new Error('document_already_exists'), {
    meta: { statusCode: 409, body: { error: { type: 'document_already_exists_exception', reason: 'exists' } } },
  });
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
        if (!accepts(req.id, req.version)) throw conflict(docs.get(req.id)?.version);
        docs.set(req.id, { version: req.version, deleted: false, source: req.document });
      } else {
        docs.set(req.id, { version: (docs.get(req.id)?.version ?? 0) + 1, deleted: false, source: req.document });
      }
      return {};
    }),
    delete: jest.fn(async (req: any) => {
      if (req.version_type === 'external') {
        if (!accepts(req.id, req.version)) throw conflict(docs.get(req.id)?.version);
        docs.set(req.id, { version: req.version, deleted: true });
      } else {
        docs.delete(req.id);
      }
      return {};
    }),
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

    it('models the documented tombstone: a late create with a lower seq does not resurrect a deleted task', async () => {
      await service.indexTask('task-1', 'user-1', 'title', 'PENDING', 5);
      await service.deleteTask('task-1', 12);

      await expect(service.indexTask('task-1', 'user-1', 'title', 'PENDING', 9)).resolves.toBeUndefined();

      expect(live('task-1')).toEqual({ version: 12, deleted: true });
    });

    it('models the documented tombstone for a task deleted before it was indexed here: a lower-seq create is rejected', async () => {
      await service.deleteTask('task-2', 20);

      await service.indexTask('task-2', 'user-1', 'title', 'PENDING', 15);

      expect(live('task-2')?.deleted).toBe(true);
    });

    it('does not treat a 409 that is not a version conflict as stale: it is logged at error, not at debug', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      es.index.mockRejectedValueOnce(otherConflict());

      await expect(service.indexTask('task-1', 'user-1', 't', 'PENDING', 5)).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('document_already_exists_exception'));
      expect(debugSpy).not.toHaveBeenCalledWith(expect.stringContaining('stale'));
    });

    it('does not treat a version conflict on the unversioned (legacy) path as stale: no version was sent', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      es.index.mockRejectedValueOnce(conflict(9));

      await expect(service.indexTask('task-1', 'user-1', 't', 'PENDING')).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('no seq'));
      expect(debugSpy).not.toHaveBeenCalledWith(expect.stringContaining('stale'));
    });

    it('logs a stale write at debug when the stored version is close to the incoming seq', async () => {
      await service.indexTask('task-1', 'user-1', 'new', 'COMPLETED', 1010);

      await service.indexTask('task-1', 'user-1', 'old', 'PENDING', 10);

      expect(debugSpy).toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('warns when the stored version is more than 1000 above the incoming seq (seq went backwards)', async () => {
      await service.indexTask('task-1', 'user-1', 'new', 'COMPLETED', 1011);

      await expect(service.indexTask('task-1', 'user-1', 'old', 'PENDING', 10)).resolves.toBeUndefined();

      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/seq went backwards|restore/i));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('1011'));
    });

    it('skips the backwards rule, and only logs at debug, when the conflict body has no current version', async () => {
      es.index.mockRejectedValueOnce(conflict());

      await expect(service.indexTask('task-1', 'user-1', 't', 'PENDING', 5)).resolves.toBeUndefined();

      expect(debugSpy).toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('re-creates the document when an index with a higher seq follows a delete', async () => {
      await service.indexTask('task-1', 'user-1', 'before', 'PENDING', 5);
      await service.deleteTask('task-1', 12);

      await service.indexTask('task-1', 'user-1', 'after', 'PENDING', 30);

      expect(live('task-1')).toEqual(expect.objectContaining({ version: 30, deleted: false }));
      expect((live('task-1')?.source as any).title).toBe('after');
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
