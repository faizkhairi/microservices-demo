import { Module } from '@nestjs/common';
import { PassportModule } from '@nestjs/passport';
import { JwtModule } from '@nestjs/jwt';
import { CacheModule } from '@nestjs/cache-manager';
import { redisStore } from 'cache-manager-ioredis-yet';
import { UsersController } from './users.controller';
import { UsersHealthController } from './users-health.controller';
import { UsersService } from './users.service';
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
        ttl: 60 * 1000, // 60 seconds in ms for cache-manager v5
      }),
    }),
  ],
  controllers: [UsersHealthController, UsersController],
  providers: [UsersService, JwtStrategy],
  exports: [UsersService],
})
export class UsersModule {}
