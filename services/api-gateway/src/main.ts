import './tracing-init';
import { onShutdown } from './tracing';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  // The proxy forwards request bodies byte for byte, so Nest's JSON and
  // urlencoded parsers are off; ProxyModule reads the raw body itself.
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  // On SIGTERM or SIGINT, close the app (onModuleDestroy hooks) before spans flush.
  onShutdown(() => app.close());

  // Enable CORS for the configured origin
  app.enableCors({
    origin: process.env.CORS_ORIGIN || 'http://localhost:3000',
    credentials: true,
  });

  const port = process.env.GATEWAY_PORT || 4000;
  await app.listen(port);

  console.log(`API Gateway running on http://localhost:${port}`);
}

bootstrap();
