import { Module } from '@nestjs/common';
import { PassportModule } from '@nestjs/passport';
import { JwtModule } from '@nestjs/jwt';
import { CacheModule } from '@nestjs/cache-manager';
import { redisStore } from 'cache-manager-ioredis-yet';
import { TasksController } from './tasks.controller';
import { TasksHealthController } from './tasks-health.controller';
import { TasksService } from './tasks.service';
import { TaskQueueService } from '../queue/task-queue.service';
import { KafkaProducerService } from '../kafka/kafka-producer.service';
import { OutboxRelayService } from '../outbox/outbox-relay.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { getJwtSecret } from '../auth/jwt-secret';

@Module({
  imports: [
    PassportModule,
    JwtModule.register({
      secret: getJwtSecret(),
      signOptions: { algorithm: 'HS256' },
      verifyOptions: { algorithms: ['HS256'] },
    }),
    CacheModule.registerAsync({
      isGlobal: false,
      useFactory: async () => ({
        store: await redisStore({
          host: process.env.REDIS_HOST || 'localhost',
          port: parseInt(process.env.REDIS_PORT || '6379'),
        }),
        ttl: 30 * 1000, // 30 seconds in ms for cache-manager v5
      }),
    }),
  ],
  controllers: [TasksHealthController, TasksController],
  providers: [
    TasksService,
    TaskQueueService,
    KafkaProducerService,
    OutboxRelayService,
    JwtStrategy,
  ],
  exports: [TasksService],
})
export class TasksModule {}
