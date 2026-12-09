import { Module } from '@nestjs/common';
import { PassportModule } from '@nestjs/passport';
import { JwtModule } from '@nestjs/jwt';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { EmailService } from '../email/email.service';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ServiceJwtStrategy } from '../auth/service-jwt.strategy';
import { KafkaConsumerController } from '../kafka/kafka-consumer.service';
import { RealtimeModule } from '../realtime/realtime.module';
import { getJwtSecret } from '../auth/jwt-secret';

@Module({
  imports: [
    PassportModule,
    RealtimeModule,
    JwtModule.register({
      secret: getJwtSecret(),
      signOptions: { algorithm: 'HS256' },
      verifyOptions: { algorithms: ['HS256'] },
    }),
  ],
  controllers: [NotificationsController, KafkaConsumerController],
  providers: [NotificationsService, EmailService, JwtStrategy, ServiceJwtStrategy],
  exports: [NotificationsService, EmailService],
})
export class NotificationsModule {}
