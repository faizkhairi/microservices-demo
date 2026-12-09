import * as http from 'http';
import { AddressInfo, Socket } from 'net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ProxyModule } from './proxy.module';

/**
 * Uses the real HttpService against a downstream that accepts the connection
 * and never answers, so the only thing that can end the call is a timeout.
 */
describe('ProxyController downstream timeout', () => {
  let app: INestApplication;
  let gatewayPort: number;
  let downstream: http.Server;
  let sockets: Socket[];
  let socketClosed: Promise<void>;
  let savedUrl: string | undefined;

  beforeAll(async () => {
    sockets = [];
    let markClosed!: () => void;
    socketClosed = new Promise<void>((resolve) => (markClosed = resolve));
    downstream = http.createServer(() => {
      // Never respond.
    });
    downstream.on('connection', (socket) => {
      sockets.push(socket);
      socket.on('close', () => markClosed());
    });
    await new Promise<void>((resolve) => downstream.listen(0, '127.0.0.1', resolve));

    savedUrl = process.env.TASK_SERVICE_URL;
    process.env.TASK_SERVICE_URL = `http://127.0.0.1:${(downstream.address() as AddressInfo).port}`;

    const moduleRef = await Test.createTestingModule({ imports: [ProxyModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0);
    gatewayPort = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => downstream.close(resolve));
    if (savedUrl === undefined) delete process.env.TASK_SERVICE_URL;
    else process.env.TASK_SERVICE_URL = savedUrl;
  });

  it('answers 503 and cancels the downstream request before the breaker timeout', async () => {
    const startedAt = Date.now();
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: gatewayPort, path: '/api/tasks/slow' }, (r) => {
          let body = '';
          r.on('data', (chunk) => (body += chunk));
          r.on('end', () => resolve({ status: r.statusCode ?? 0, body }));
        })
        .on('error', reject);
    });
    const elapsed = Date.now() - startedAt;

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual(expect.objectContaining({ statusCode: 503 }));
    // The client timeout (4500 ms) fires before the breaker timeout (5000 ms).
    expect(elapsed).toBeLessThan(4900);

    // The gateway must have aborted its request, which closes the socket. The
    // race with a timer keeps a failure fast and readable instead of a hang.
    const closed = await Promise.race([
      socketClosed.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    expect(closed).toBe(true);
  }, 15_000);
});
