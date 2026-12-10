import './tracing-init';
import { onShutdown } from './tracing';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { getServiceJwtSecret } from './auth/jwt-secret';

async function bootstrap() {
  // Fail at start-up, not on the first job, when the service secret is missing.
  getServiceJwtSecret();

  const app = await NestFactory.create(AppModule);
  // On SIGTERM or SIGINT, close the app (onModuleDestroy hooks) before spans flush.
  onShutdown(() => app.close());

  await app.listen(3000); // Port doesn't matter, worker doesn't expose HTTP

  console.log(`⚙️  Queue Worker started - processing jobs from Redis`);
}

bootstrap();
