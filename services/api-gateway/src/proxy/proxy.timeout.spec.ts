import * as http from 'http';
import { AddressInfo, Socket } from 'net';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { BREAKER_TIMEOUT_MS, CircuitBreakerService } from './circuit-breaker.service';
import { ProxyModule } from './proxy.module';

/** The gateway gives up on the downstream 500 ms before the breaker does. */
const UPSTREAM_DEADLINE_MS = BREAKER_TIMEOUT_MS - 500;
/** Slack for timer jitter. The socket must not close earlier than the deadline minus this. */
const LOWER_SLACK_MS = 500;

interface Harness {
  gatewayPort: number;
  /** Resolves when the first downstream connection closes, with the time since it was accepted. */
  socketClosed: Promise<number>;
  /** Stats of the breaker that guards the downstream, to tell its timeout from the client abort. */
  breakerStats(): { timeouts: number; failures: number; fires: number };
  /** Sends GET /api/tasks/slow through the gateway and resolves with its answer. */
  getSlow(): Promise<{ status: number; body: string }>;
  close(): Promise<void>;
}

/**
 * Boots the real gateway with the real HttpService against a downstream
 * defined by `onRequest`, so the only thing that can end the call is a timeout.
 */
async function startHarness(
  onRequest: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<Harness> {
  const sockets: Socket[] = [];
  let acceptedAt = 0;
  let markClosed!: (elapsedMs: number) => void;
  const socketClosed = new Promise<number>((resolve) => (markClosed = resolve));

  const downstream = http.createServer(onRequest);
  downstream.on('connection', (socket) => {
    if (sockets.length === 0) {
      acceptedAt = Date.now();
      socket.on('close', () => markClosed(Date.now() - acceptedAt));
    }
    sockets.push(socket);
  });
  await new Promise<void>((resolve) => downstream.listen(0, '127.0.0.1', resolve));

  const savedUrl = process.env.TASK_SERVICE_URL;
  process.env.TASK_SERVICE_URL = `http://127.0.0.1:${(downstream.address() as AddressInfo).port}`;

  const moduleRef = await Test.createTestingModule({ imports: [ProxyModule] }).compile();
  const app: INestApplication = moduleRef.createNestApplication({ bodyParser: false });
  await app.listen(0);
  const gatewayPort = (app.getHttpServer().address() as AddressInfo).port;

  return {
    gatewayPort,
    socketClosed,
    breakerStats: () => moduleRef.get(CircuitBreakerService).getStates()[0].stats,
    getSlow: () =>
      new Promise((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port: gatewayPort, path: '/api/tasks/slow' }, (r) => {
            let body = '';
            r.on('data', (chunk) => (body += chunk));
            r.on('end', () => resolve({ status: r.statusCode ?? 0, body }));
          })
          .on('error', reject);
      }),
    close: async () => {
      await app.close();
      sockets.forEach((socket) => socket.destroy());
      await new Promise((resolve) => downstream.close(resolve));
      if (savedUrl === undefined) delete process.env.TASK_SERVICE_URL;
      else process.env.TASK_SERVICE_URL = savedUrl;
    },
  };
}

/**
 * The deadline must be what ends the call, not the breaker. That is read from
 * the breaker itself (it counts a timeout of its own separately from a failed
 * action) and from the downstream socket closing, so the test uses no timer
 * and no wall time upper bound that a loaded runner could stretch. Timers and
 * sockets only ever run late, so the lower bound cannot flip under load: it
 * proves the 4500 ms deadline did the closing and not an instant failure.
 */
async function expectSocketClosedByUpstreamDeadline(harness: Harness) {
  // Resolves when the gateway answers. A hang fails on the jest timeout.
  const res = await harness.getSlow();

  expect(harness.breakerStats()).toEqual(
    expect.objectContaining({ fires: 1, failures: 1, timeouts: 0 }),
  );
  expect(res.status).toBe(504);
  expect(JSON.parse(res.body)).toEqual(
    expect.objectContaining({ statusCode: 504, error: 'Gateway Timeout' }),
  );

  const closedAfterMs = await harness.socketClosed;
  expect(closedAfterMs).toBeGreaterThanOrEqual(UPSTREAM_DEADLINE_MS - LOWER_SLACK_MS);
}

describe('ProxyController downstream timeout', () => {
  describe('downstream that accepts the connection and never answers', () => {
    let harness: Harness;
    beforeAll(async () => {
      harness = await startHarness(() => {
        // Never respond.
      });
    });
    afterAll(() => harness.close());

    it('answers 504 and closes the downstream socket before the breaker timeout', async () => {
      await expectSocketClosedByUpstreamDeadline(harness);
    }, 15_000);
  });

  describe('downstream that sends headers and then drips one byte every 500 ms forever', () => {
    let harness: Harness;
    let drips: NodeJS.Timeout[];
    beforeAll(async () => {
      drips = [];
      harness = await startHarness((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.flushHeaders();
        const drip = setInterval(() => res.write('x'), 500);
        drips.push(drip);
        res.on('close', () => clearInterval(drip));
      });
    });
    afterAll(async () => {
      drips.forEach(clearInterval);
      await harness.close();
    });

    // The client's idle timeout never fires here, because bytes keep arriving.
    // Only an absolute deadline on the whole call can close the socket.
    it('answers 504 and closes the downstream socket before the breaker timeout', async () => {
      await expectSocketClosedByUpstreamDeadline(harness);
    }, 15_000);
  });
});
