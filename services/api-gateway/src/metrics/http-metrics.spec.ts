import { INestApplication } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { Test } from '@nestjs/testing';
import { PrometheusModule } from '@willsoto/nestjs-prometheus';
import { register } from 'prom-client';
import { of } from 'rxjs';
import { HttpMetricsModule } from './http-metrics.module';
import { ProxyModule } from '../proxy/proxy.module';

// On Express 4 the `*path` route only matches URLs ending in "path" (fixed in
// a separate branch); this URL matches the route both before and after that fix.
const TASKS_URL = '/api/tasks/lookup-path';

describe('Gateway HTTP metrics', () => {
  let app: INestApplication;
  let base: string;
  const request = jest.fn();

  beforeAll(async () => {
    register.clear();
    const moduleRef = await Test.createTestingModule({
      imports: [
        PrometheusModule.register({ defaultMetrics: { enabled: false }, path: '/metrics' }),
        HttpMetricsModule,
        ProxyModule,
      ],
    })
      .overrideProvider(HttpService)
      .useValue({ request })
      .compile();

    app = moduleRef.createNestApplication();
    await app.listen(0);
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app.close();
    register.clear();
  });

  const scrape = async () => (await fetch(`${base}/metrics`)).text();

  it('registers the series the Grafana dashboard queries, with the real status code', async () => {
    request.mockReturnValue(of({ status: 404, data: { message: 'nope' } }));

    const res = await fetch(`${base}${TASKS_URL}`);
    expect(res.status).toBe(404);

    const body = await scrape();
    expect(body).toMatch(
      /http_requests_total\{method="GET",route="\/api\/tasks\/\*[a-z]*",status_code="404"\} 1\n/,
    );
    expect(body).toMatch(
      /http_request_duration_seconds_bucket\{le="[^"]+",method="GET",route="\/api\/tasks\/\*[a-z]*",status_code="404"\} 1\n/,
    );
    expect(body).toMatch(
      /http_request_duration_seconds_count\{method="GET",route="\/api\/tasks\/\*[a-z]*",status_code="404"\} 1\n/,
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('counts a request that matches no handler as route "unmatched", never by raw URL', async () => {
    const res = await fetch(`${base}/no/such/thing-8f14e45f`);
    expect(res.status).toBe(404);

    const body = await scrape();
    expect(body).toContain(
      'http_requests_total{method="GET",route="unmatched",status_code="404"} 1\n',
    );
    expect(body).toContain(
      'http_request_duration_seconds_count{method="GET",route="unmatched",status_code="404"} 1\n',
    );
    // No high-cardinality label: the raw path must not leak into any series.
    expect(body).not.toContain('8f14e45f');
  });

  it('labels a matched request with its route template, not the raw URL', async () => {
    request.mockReturnValue(of({ status: 200, data: {} }));

    await fetch(`${base}/api/tasks/id-0b1f6a-path`);
    await fetch(`${base}/api/tasks/id-77c2d9-path`);

    const body = await scrape();
    expect(body).not.toContain('id-0b1f6a');
    expect(body).not.toContain('id-77c2d9');
    expect(body).toMatch(
      /http_requests_total\{method="GET",route="\/api\/tasks\/\*[a-z]*",status_code="200"\} 2\n/,
    );
  });

  it('does not count scrapes of /metrics itself', async () => {
    await scrape();
    await scrape();

    expect(await scrape()).not.toContain('route="/metrics"');
  });
});
