// Runs in a child process started by tracing.spec.ts, never imported by the app.
//
// It mirrors main.ts: tracing-init is the FIRST import, so the http
// instrumentation can patch core modules before anything else loads them. That
// cannot be tested inside Jest, whose module registry bypasses the hooks the
// instrumentation relies on.
import './tracing-init';
import { context, createContextKey } from '@opentelemetry/api';
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ProxyModule } from './proxy/proxy.module';
import { onShutdown } from './tracing';

// Same key the OpenTelemetry SDK uses to suppress tracing. The fixture's own
// client requests must not be traced: the undici instrumentation would replace
// the traceparent header the test sends on purpose.
const SUPPRESS_TRACING = createContextKey('OpenTelemetry SDK Context Key SUPPRESS_TRACING');
const untraced = <T>(fn: () => T): T => context.with(context.active().setValue(SUPPRESS_TRACING, true), fn);

// Stands in for the Prisma and Kafka providers: proves Nest's destroy hooks
// run on a signal, before the process exits.
@Injectable()
class DestroyProbe implements OnModuleDestroy {
  onModuleDestroy() {
    console.log('MODULE_DESTROYED');
  }
}

async function main() {
  const moduleRef = await Test.createTestingModule({
    imports: [ProxyModule],
    providers: [DestroyProbe],
  }).compile();
  const app = moduleRef.createNestApplication();
  await app.listen(0);
  const base = await app.getUrl();
  const path = process.env.FIXTURE_PATH as string;

  // First request has no trace header, the second continues a caller's trace.
  await untraced(() => fetch(`${base}${path}`));
  await untraced(() =>
    fetch(`${base}${path}`, {
      headers: { traceparent: process.env.FIXTURE_TRACEPARENT as string },
    }),
  );

  // Third request carries a secret in the query string, as the Socket.IO
  // handshake does with `?token=`.
  await untraced(() => fetch(`${base}${path}?token=${process.env.FIXTURE_SECRET}&keep=1`));

  // Same wiring as main.ts. The handler closes the app, flushes buffered spans
  // to the collector, then exits 143. Emitting the event works on every
  // platform; process.kill with SIGTERM would skip the handler on Windows.
  onShutdown(() => app.close());
  process.emit('SIGTERM');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
