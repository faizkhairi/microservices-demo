import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ProxyModule } from './proxy/proxy.module';
import { HealthModule } from './health/health.module';
import { HttpMetricsModule } from './metrics/http-metrics.module';
import { PrometheusModule } from '@willsoto/nestjs-prometheus';

@Module({
  imports: [
    HttpModule,
    ProxyModule,
    HealthModule,
    HttpMetricsModule,
    PrometheusModule.register({
      defaultMetrics: { enabled: true },
      path: '/metrics',
    }),
  ],
})
export class AppModule {}
