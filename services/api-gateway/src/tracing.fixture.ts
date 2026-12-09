// Runs in a child process started by tracing.spec.ts, never imported by the app.
//
// It mirrors main.ts: tracing-init is the FIRST import, so the http
// instrumentation can patch core modules before anything else loads them. That
// cannot be tested inside Jest, whose module registry bypasses the hooks the
// instrumentation relies on.
import './tracing-init';
import { Test } from '@nestjs/testing';
import { ProxyModule } from './proxy/proxy.module';

async function main() {
  const moduleRef = await Test.createTestingModule({
    imports: [ProxyModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  await app.listen(0);
  const base = await app.getUrl();
  const path = process.env.FIXTURE_PATH as string;

  // First request has no trace header, the second continues a caller's trace.
  await fetch(`${base}${path}`);
  await fetch(`${base}${path}`, {
    headers: { traceparent: process.env.FIXTURE_TRACEPARENT as string },
  });

  // Third request carries a secret in the query string, as the Socket.IO
  // handshake does with `?token=`.
  await fetch(`${base}${path}?token=${process.env.FIXTURE_SECRET}&keep=1`);

  await app.close();

  // Run the real shutdown handler so buffered spans are flushed to the
  // collector. Emitting the event works on every platform; process.kill with
  // SIGTERM would skip the handler on Windows.
  process.emit('SIGTERM');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
