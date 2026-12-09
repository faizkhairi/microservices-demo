import './tracing-init';
import { onShutdown } from './tracing';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  // On SIGTERM or SIGINT, close the app (onModuleDestroy hooks) before spans flush.
  onShutdown(() => app.close());

  await app.listen(3000); // Port doesn't matter, worker doesn't expose HTTP

  console.log(`⚙️  Queue Worker started - processing jobs from Redis`);
}

bootstrap();
