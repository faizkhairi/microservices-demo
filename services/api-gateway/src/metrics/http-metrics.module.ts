import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import {
  makeCounterProvider,
  makeHistogramProvider,
} from '@willsoto/nestjs-prometheus';
import {
  HTTP_REQUESTS_TOTAL,
  HTTP_REQUEST_DURATION_SECONDS,
  HttpMetricsMiddleware,
} from './http-metrics.middleware';
import { MetricsAuthMiddleware } from './metrics-auth.middleware';

@Module({
  providers: [
    makeCounterProvider({
      name: HTTP_REQUESTS_TOTAL,
      help: 'Total number of HTTP requests handled by the gateway',
      labelNames: ['method', 'route', 'status_code'],
    }),
    makeHistogramProvider({
      name: HTTP_REQUEST_DURATION_SECONDS,
      help: 'Duration of HTTP requests handled by the gateway, in seconds',
      labelNames: ['method', 'route', 'status_code'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    }),
    HttpMetricsMiddleware,
    MetricsAuthMiddleware,
  ],
})
export class HttpMetricsModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Rejected scrapes never reach the handler, so they are not counted below.
    consumer.apply(MetricsAuthMiddleware).forRoutes('/metrics');
    // Applies to every request, including ones that match no route.
    consumer.apply(HttpMetricsMiddleware).forRoutes('*');
  }
}
