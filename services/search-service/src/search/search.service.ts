import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ElasticsearchService } from '@nestjs/elasticsearch';

const TASKS_INDEX = 'tasks';

/** True for the 409 Elasticsearch returns when an external version is not newer. */
const isVersionConflict = (err: unknown): boolean => {
  const e = err as { meta?: { statusCode?: number }; statusCode?: number };
  return e?.meta?.statusCode === 409 || e?.statusCode === 409;
};

const isNotFound = (err: unknown): boolean => {
  const e = err as { meta?: { statusCode?: number }; statusCode?: number };
  return e?.meta?.statusCode === 404 || e?.statusCode === 404;
};

@Injectable()
export class SearchService implements OnModuleInit {
  private readonly logger = new Logger(SearchService.name);
  private warnedMissingSeq = false;

  constructor(private readonly esService: ElasticsearchService) {}

  async onModuleInit() {
    await this.ensureIndex();
  }

  private async ensureIndex() {
    const exists = await this.esService.indices.exists({ index: TASKS_INDEX });
    if (!exists) {
      await this.esService.indices.create({
        index: TASKS_INDEX,
        mappings: {
          properties: {
            taskId: { type: 'keyword' },
            userId: { type: 'keyword' },
            title: { type: 'text' },
            status: { type: 'keyword' },
            indexedAt: { type: 'date' },
          },
        },
      });
      this.logger.log(`Created index: ${TASKS_INDEX}`);
    }
  }

  /**
   * Elasticsearch version parameters for an event.
   *
   * The task-service relay stamps every event with `seq`, the order it
   * published the task's rows in. Using it as an external version makes
   * Elasticsearch accept a write only when it is newer than the stored one, so
   * a late copy of an older event (a producer retry that landed after later
   * events) is rejected with a 409 instead of overwriting newer data. A delete
   * with an external version leaves a tombstone that keeps its version for
   * `index.gc_deletes` (60 s by default, left unchanged), which stops a late
   * task.created from resurrecting a deleted task inside that window. The late
   * copies seen come from a producer's 5 retries, about 10 s.
   *
   * An event with no valid seq (sent before the relay added it) is written
   * unversioned, as before; that is logged once.
   */
  private versioning(seq: unknown): { version?: number; version_type?: 'external' } {
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0) {
      return { version: seq, version_type: 'external' };
    }
    if (!this.warnedMissingSeq) {
      this.warnedMissingSeq = true;
      this.logger.warn(
        'Received an event without a valid seq; writing it unversioned (legacy path). Logged once.',
      );
    }
    return {};
  }

  async indexTask(
    taskId: string,
    userId: string,
    title: string,
    status: string = 'PENDING',
    seq?: number,
  ) {
    try {
      await this.esService.index({
        index: TASKS_INDEX,
        id: taskId,
        document: { taskId, userId, title, status, indexedAt: new Date() },
        ...this.versioning(seq),
      });
    } catch (err) {
      if (isVersionConflict(err)) {
        // A newer version is already stored (or this event was redelivered).
        // That is the outcome we want, so do not retry or fail the consumer.
        this.logger.debug(`Ignored stale index of task ${taskId} (seq ${seq}): newer version already stored`);
        return;
      }
      throw err;
    }
    this.logger.log(`Indexed task: ${taskId}`);
  }

  async updateTask(taskId: string, status: string) {
    await this.esService.update({
      index: TASKS_INDEX,
      id: taskId,
      doc: { status, updatedAt: new Date() },
    });
  }

  async deleteTask(taskId: string, seq?: number) {
    await this.esService
      .delete({ index: TASKS_INDEX, id: taskId, ...this.versioning(seq) })
      .catch((err) => {
        if (isVersionConflict(err)) {
          this.logger.debug(`Ignored stale delete of task ${taskId} (seq ${seq}): newer version already stored`);
        } else if (!isNotFound(err)) {
          // A 404 is expected (the task may never have been indexed). Anything
          // else was already swallowed before; now it is at least visible.
          this.logger.warn(`Delete of task ${taskId} failed: ${(err as Error)?.message}`);
        }
      });
  }

  async search(query: string, userId?: string) {
    const must: any[] = [{ multi_match: { query, fields: ['title'] } }];
    if (userId) {
      must.push({ term: { userId } });
    }

    const result = await this.esService.search({
      index: TASKS_INDEX,
      query: { bool: { must } },
    });

    return {
      total: (result.hits.total as any)?.value ?? 0,
      hits: result.hits.hits.map((h) => h._source),
    };
  }

  async healthCheck() {
    const health = await this.esService.cluster.health();
    return { status: health.status, index: TASKS_INDEX };
  }
}
