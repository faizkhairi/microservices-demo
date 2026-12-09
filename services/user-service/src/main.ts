import './tracing-init';
import { onShutdown } from './tracing';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  // On SIGTERM or SIGINT, close the app (onModuleDestroy hooks) before spans flush.
  onShutdown(() => app.close());

  // Enable CORS
  app.enableCors({
    origin: [
      'http://localhost:3000', // Frontend
      'http://localhost:4000', // API Gateway
    ],
    credentials: true,
  });

  // Enable validation pipes
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  const port = process.env.USER_SERVICE_PORT || 4002;
  await app.listen(port);

  console.log(`👤 User Service running on http://localhost:${port}`);
}

bootstrap();
