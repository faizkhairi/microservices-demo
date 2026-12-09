import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { ProxyController } from './proxy.controller';
import { CircuitBreakerService } from './circuit-breaker.service';

@Module({
  imports: [HttpModule],
  controllers: [ProxyController],
  providers: [CircuitBreakerService],
  // Exported so the health module reads the same breakers the proxy fires.
  exports: [CircuitBreakerService],
})
export class ProxyModule {}
