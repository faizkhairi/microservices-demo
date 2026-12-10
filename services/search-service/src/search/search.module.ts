import { Module } from '@nestjs/common';
import { PassportModule } from '@nestjs/passport';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';
import { KafkaConsumerController } from '../kafka/kafka-consumer.controller';
import { JwtStrategy } from '../auth/jwt.strategy';

@Module({
  imports: [PassportModule],
  controllers: [SearchController, KafkaConsumerController],
  providers: [SearchService, JwtStrategy],
})
export class SearchModule {}
