import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import { Counter, Histogram } from 'prom-client';
import { Request, Response } from 'express';
import { Observable } from 'rxjs';

export const HTTP_REQUESTS_TOTAL = 'http_requests_total';
export const HTTP_REQUEST_DURATION_SECONDS = 'http_request_duration_seconds';

/**
 * Records the two metrics the Grafana dashboard queries. The measurement is
 * taken on the response `finish` event, so the status code is the one the
 * client actually received, including errors mapped by exception filters.
 *
 * The `route` label is the route pattern (for example `/api/tasks/*path`),
 * never the raw URL, to keep label cardinality bounded.
 */
@Injectable()
export class HttpMetricsInterceptor implements NestInterceptor {
  constructor(
    @InjectMetric(HTTP_REQUESTS_TOTAL)
    private readonly requests: Counter<string>,
    @InjectMetric(HTTP_REQUEST_DURATION_SECONDS)
    private readonly duration: Histogram<string>,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const stop = this.duration.startTimer();

    res.once('finish', () => {
      const route: string = req.route?.path ?? 'unmatched';
      // Scrapes of the metrics endpoint are not traffic worth graphing.
      if (route === '/metrics') return;

      const labels = {
        method: req.method,
        route,
        status_code: String(res.statusCode),
      };
      this.requests.inc(labels);
      stop(labels);
    });

    return next.handle();
  }
}
