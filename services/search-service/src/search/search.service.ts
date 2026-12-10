import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ElasticsearchService } from '@nestjs/elasticsearch';

const TASKS_INDEX = 'tasks';

type EsError = {
  meta?: { statusCode?: number; body?: { error?: { type?: string; reason?: string } } };
  statusCode?: number;
};

const VERSION_CONFLICT_TYPE = 'version_conflict_engine_exception';

/**
 * Version conflicts are expected now and then: a late copy of an older event is
 * exactly what external versioning rejects. So they are counted and reported
 * at most once per this interval, not once per message.
 */
const CONFLICT_WARN_INTERVAL_MS = 60_000;

/**
 * True for the 409 Elasticsearch returns when an external version is not newer.
 * Other 409s (a create on an existing id, say) are real failures, so the body
 * type is checked, not only the status.
 */
const isVersionConflict = (err: unknown): boolean => {
  const e = err as EsError;
  return e?.meta?.statusCode === 409 && e.meta.body?.error?.type === VERSION_CONFLICT_TYPE;
};

/**
 * The version Elasticsearch has stored, read from the conflict reason
 * ("... current version [N] is higher or equal to the one provided [M]").
 * The body has no structured field for it, so this parses the message text;
 * when the text does not match, it returns undefined and the warning says the
 * stored version is unknown.
 */
const storedVersionOf = (err: unknown): number | undefined => {
  const reason = (err as EsError)?.meta?.body?.error?.reason;
  const match = typeof reason === 'string' ? /current version \[(\d+)\]/.exec(reason) : null;
  return match ? Number(match[1]) : undefined;
};

const statusOf = (err: unknown): number | undefined => {
  const e = err as EsError;
  return e?.meta?.statusCode ?? e?.statusCode;
};

const isNotFound = (err: unknown): boolean => statusOf(err) === 404;

/** 4xx statuses that describe the cluster or the moment, not the event, so a retry can succeed. */
const RETRYABLE_CLIENT_STATUSES = new Set([401, 403, 408, 429]);

/**
 * Error types that report the state of the cluster, not the event: the index is
 * missing (404) or closed (400). The same write succeeds once an operator
 * creates or opens the index, so these are retried even though they are 4xx.
 */
const CLUSTER_STATE_TYPES = new Set(['index_not_found_exception', 'index_closed_exception']);

/**
 * Names of the Elasticsearch client errors (@elastic/transport 8.x) that carry
 * no status and describe the connection or the server, never the event:
 * - ConnectionError, TimeoutError, NoLivingConnectionsError: no answer.
 * - RequestAbortedError: this service passes no abort signal, so it is a
 *   dropped socket or a response over the client's size limit (the limits
 *   apply to the response, not our request).
 * - ProductNotSupportedError: a 2xx without the x-elastic-product header, so a
 *   proxy or the wrong server sits at the URL.
 * - DeserializationError: the RESPONSE body is not JSON (a proxy error page, a
 *   truncated reply). The request side is SerializationError, which is ours.
 * An operator fixes these, and dropping events meanwhile would lose data.
 * Matched by name because the client's error classes are not part of the
 * stable API surface this service imports.
 */
const TRANSPORT_ERROR_NAMES = new Set([
  'ConnectionError',
  'TimeoutError',
  'NoLivingConnectionsError',
  'RequestAbortedError',
  'ProductNotSupportedError',
  'DeserializationError',
]);

/**
 * True when a retry of the same event can succeed: a 5xx, 401 or 403 (a
 * credentials or configuration fault that a restart or a fix clears, where
 * dropping every event would be worse than stalling), 408, 429 (busy), a
 * cluster-state type (missing or closed index), or a real transport error.
 *
 * An error with no status that is not a transport error is not retryable: it is
 * raised on this side (a TypeError, a client SerializationError or
 * ConfigurationError), and the same event would fail the same way for ever.
 * Likewise a 4xx that rejects the request itself (400 mapping error, 413 too
 * large, a 409 that is not a version conflict).
 */
const isRetryable = (err: unknown): boolean => {
  const status = statusOf(err);
  if (status === undefined) {
    return TRANSPORT_ERROR_NAMES.has((err as { name?: string } | undefined)?.name ?? '');
  }
  if (status >= 500 || RETRYABLE_CLIENT_STATUSES.has(status)) {
    return true;
  }
  const type = (err as EsError).meta?.body?.error?.type;
  return type !== undefined && CLUSTER_STATE_TYPES.has(type);
};

@Injectable()
export class SearchService implements OnModuleInit {
  private readonly logger = new Logger(SearchService.name);
  private warnedMissingSeq = false;
  private conflictsSinceWarning = 0;
  private lastConflictWarningAt: number | undefined;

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
   * seq values start above 1000000000 (task-service migration add_outbox_seq),
   * higher than the internal version of any document indexed before versioning, so the
   * first versioned write to such a document is accepted.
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

  /**
   * Records a write that lost to a newer stored version. Every one is logged at
   * debug. A warning is logged at most once per CONFLICT_WARN_INTERVAL_MS, with
   * the number of conflicts since the previous warning and the latest write.
   *
   * There is no threshold on how far the stored version is above seq. seq is a
   * single BIGSERIAL shared by every task, so the gap between two writes of one
   * task is the number of outbox rows written meanwhile: under load a normal
   * late copy is far behind, and a small real reset (seq going backwards after
   * a database restore) is not. A rate, read with the stored version in the
   * warning, says more than one number. The count is reported with the next
   * conflict after the interval; there is no timer, so conflicts after the
   * last warning are not flushed until another one arrives.
   */
  private logStale(op: 'index' | 'delete', taskId: string, seq: number, err: unknown) {
    this.logger.debug(`Ignored stale ${op} of task ${taskId} (seq ${seq}): newer version already stored`);
    this.conflictsSinceWarning++;
    const now = Date.now();
    if (this.lastConflictWarningAt !== undefined && now - this.lastConflictWarningAt < CONFLICT_WARN_INTERVAL_MS) {
      return;
    }
    const stored = storedVersionOf(err);
    const count = this.conflictsSinceWarning;
    this.logger.warn(
      `${count} version conflict${count === 1 ? '' : 's'} since the last warning (rejected as stale). ` +
        `Latest: ${op} of task ${taskId}, seq ${seq}, stored version ${stored ?? 'unknown'}. A few are expected ` +
        '(late copies of retried sends). A steady stream, or stored versions at or above recent seq values, ' +
        'suggest seq went backwards (for example a task-service database restore); check the outbox seq sequence.',
    );
    this.conflictsSinceWarning = 0;
    this.lastConflictWarningAt = now;
  }

  /**
   * Decides what a failed write means for the Kafka consumer. This service has
   * no skip or dead-letter handling: a handler that throws makes kafkajs retry
   * the same offset, and a message that can never succeed would then stall its
   * partition for good. So a retryable failure is rethrown (the offset is not
   * committed and the event comes back), and any other failure is logged at
   * error, with the task id and seq, and dropped so the partition moves on.
   * A dropped event is not recovered by this service: it stays in the log only.
   */
  private skipOrRethrow(op: 'index' | 'delete', taskId: string, seq: number | undefined, err: unknown): void {
    if (isRetryable(err)) {
      throw err;
    }
    const e = err as EsError & { name?: string; message?: string };
    const status = statusOf(err);
    const cause =
      status === undefined
        ? `${e?.name ?? 'Error'}: ${e?.message ?? 'no message'}`
        : `${status} (${e?.meta?.body?.error?.type ?? 'unknown error type'})`;
    this.logger.error(
      `Skipping ${op} of task ${taskId} (${seq === undefined ? 'no seq' : `seq ${seq}`}): failed with ${cause}; ` +
        'retrying cannot succeed, so the event is dropped.',
    );
  }

  async indexTask(
    taskId: string,
    userId: string,
    title: string,
    status: string = 'PENDING',
    seq?: number,
  ) {
    const versioning = this.versioning(seq);
    try {
      await this.esService.index({
        index: TASKS_INDEX,
        id: taskId,
        document: { taskId, userId, title, status, indexedAt: new Date() },
        ...versioning,
      });
    } catch (err) {
      // Only a conflict on a write that sent an external version is "stale".
      if (versioning.version !== undefined && isVersionConflict(err)) {
        // A newer version is already stored (or this event was redelivered).
        // That is the outcome we want, so do not retry or fail the consumer.
        this.logStale('index', taskId, versioning.version, err);
        return;
      }
      this.skipOrRethrow('index', taskId, seq, err);
      return;
    }
    this.logger.log(`Indexed task: ${taskId}`);
  }

  async deleteTask(taskId: string, seq?: number) {
    const versioning = this.versioning(seq);
    try {
      await this.esService.delete({ index: TASKS_INDEX, id: taskId, ...versioning });
    } catch (err) {
      if (versioning.version !== undefined && isVersionConflict(err)) {
        this.logStale('delete', taskId, versioning.version, err);
        return;
      }
      // A 404 is expected: the task may never have been indexed, or the event
      // is a replay.
      if (isNotFound(err)) {
        return;
      }
      this.skipOrRethrow('delete', taskId, seq, err);
    }
  }

  /**
   * `userId` is required and always filters: there is no way to search across
   * users. A falsy value would be a caller bug that returns every user's tasks,
   * so it throws instead of dropping the filter.
   */
  async search(query: string, userId: string) {
    if (!userId) {
      throw new Error('search requires a userId');
    }
    const must: any[] = [
      { multi_match: { query, fields: ['title'] } },
      { term: { userId } },
    ];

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
