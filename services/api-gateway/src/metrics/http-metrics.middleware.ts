import { Injectable, NestMiddleware } from '@nestjs/common';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import { Counter, Histogram } from 'prom-client';
import { NextFunction, Request, Response } from 'express';

export const HTTP_REQUESTS_TOTAL = 'http_requests_total';
export const HTTP_REQUEST_DURATION_SECONDS = 'http_request_duration_seconds';

/** Label used when no route matched, so label cardinality stays bounded. */
export const UNMATCHED_ROUTE = 'unmatched';

/**
 * status_code label for a request the client abandoned before the response was
 * complete. One fixed value, so label cardinality stays bounded.
 */
export const ABORTED_STATUS = 'aborted';

/**
 * The route pattern that handled the request (for example `/api/tasks/*path`),
 * or `unmatched`. Never the raw URL: ids in paths would create one series each.
 */
export function routeLabel(req: Pick<Request, 'route' | 'baseUrl'>): string {
  const path: unknown = req.route?.path;
  return typeof path === 'string' ? `${req.baseUrl ?? ''}${path}` : UNMATCHED_ROUTE;
}

/**
 * Records the two metrics the Grafana dashboard queries. It is middleware, not
 * an interceptor, because interceptors only run once a handler has matched, so
 * a 404 for an unknown path would never be counted. The measurement is taken
 * on the response `finish` event, so the status code is the one the client
 * actually received, including errors mapped by exception filters and the
 * default 404. A request the client abandons never emits `finish`, only
 * `close`, so that case is counted with status_code="aborted".
 */
@Injectable()
export class HttpMetricsMiddleware implements NestMiddleware {
  constructor(
    @InjectMetric(HTTP_REQUESTS_TOTAL)
    private readonly requests: Counter<string>,
    @InjectMetric(HTTP_REQUEST_DURATION_SECONDS)
    private readonly duration: Histogram<string>,
  ) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const stop = this.duration.startTimer();

    let recorded = false;
    const record = (statusCode: string) => {
      if (recorded) return;
      recorded = true;

      const route = routeLabel(req);
      // Scrapes of the metrics endpoint are not traffic worth graphing.
      if (route === '/metrics') return;

      const labels = {
        method: req.method,
        route,
        status_code: statusCode,
      };
      this.requests.inc(labels);
      stop(labels);
    };

    res.once('finish', () => record(String(res.statusCode)));
    // `close` fires after `finish` for a completed response; when the response
    // never finished, the client went away first.
    res.once('close', () => {
      if (!res.writableFinished) record(ABORTED_STATUS);
    });

    next();
  }
}
