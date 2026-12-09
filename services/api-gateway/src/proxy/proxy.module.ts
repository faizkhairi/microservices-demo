import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ProxyController } from './proxy.controller';
import { CircuitBreakerService } from './circuit-breaker.service';
import { rawBody } from './raw-body.middleware';

@Module({
  imports: [HttpModule],
  controllers: [ProxyController],
  providers: [CircuitBreakerService],
  // Exported so the health module reads the same breakers the proxy fires.
  exports: [CircuitBreakerService],
})
export class ProxyModule implements NestModule {
  /**
   * The proxy forwards bodies untouched, so they are read raw here. The app
   * must be created with `bodyParser: false`, or Nest's own parsers would
   * consume the stream first.
   */
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(rawBody()).forRoutes(ProxyController);
  }
}
