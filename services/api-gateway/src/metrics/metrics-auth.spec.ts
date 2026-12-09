import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrometheusModule } from '@willsoto/nestjs-prometheus';
import { register } from 'prom-client';
import { HttpMetricsModule } from './http-metrics.module';

describe('/metrics access control (METRICS_TOKEN)', () => {
  let app: INestApplication;
  let base: string;
  const original = process.env.METRICS_TOKEN;

  beforeAll(async () => {
    register.clear();
    const moduleRef = await Test.createTestingModule({
      imports: [
        PrometheusModule.register({ defaultMetrics: { enabled: false }, path: '/metrics' }),
        HttpMetricsModule,
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.listen(0);
    base = await app.getUrl();
  });

  afterAll(async () => {
    await app.close();
    register.clear();
    if (original === undefined) delete process.env.METRICS_TOKEN;
    else process.env.METRICS_TOKEN = original;
  });

  const get = (headers: Record<string, string> = {}) =>
    fetch(`${base}/metrics`, { headers });

  describe('when METRICS_TOKEN is unset', () => {
    beforeEach(() => {
      delete process.env.METRICS_TOKEN;
    });

    it('serves metrics without credentials, as before', async () => {
      const res = await get();
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('# HELP http_requests_total');
    });

    it('treats an empty value as unset', async () => {
      process.env.METRICS_TOKEN = '';
      expect((await get()).status).toBe(200);
    });
  });

  describe('when METRICS_TOKEN is set', () => {
    const token = 's3cret-metrics-token';

    beforeEach(() => {
      process.env.METRICS_TOKEN = token;
    });

    it('serves metrics to a matching bearer token', async () => {
      const res = await get({ authorization: `Bearer ${token}` });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('# HELP http_requests_total');
    });

    it.each(['bearer', 'BEARER', 'BeArEr'])(
      'accepts the scheme in any letter case (%s), per RFC 7235',
      async (scheme) => {
        const res = await get({ authorization: `${scheme} ${token}` });
        expect(res.status).toBe(200);
      },
    );

    it('still compares the token itself case-sensitively', async () => {
      const res = await get({ authorization: `bearer ${token.toUpperCase()}` });
      expect(res.status).toBe(401);
    });

    it('does not change the HTTP counters when a scrape is rejected', async () => {
      const httpSeries = (text: string) =>
        text
          .split('\n')
          .filter((line) => /^http_request(s_total|_duration_seconds)/.test(line))
          .join('\n');
      const authorized = { authorization: `Bearer ${token}` };

      const before = httpSeries(await (await get(authorized)).text());
      const rejected: Record<string, string>[] = [
        {},
        { authorization: 'Bearer wrong' },
        { authorization: `Basic ${token}` },
      ];
      for (const headers of rejected) {
        expect((await get(headers)).status).toBe(401);
      }
      const after = httpSeries(await (await get(authorized)).text());

      expect(after).toBe(before);
      expect(after).not.toContain('status_code="401"');
    });

    it('rejects a request with no Authorization header', async () => {
      const res = await get();
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      expect(await res.text()).not.toContain('http_requests_total');
    });

    it.each([
      ['a wrong token of the same length', 'Bearer s3cret-metrics-tokeX'],
      ['a wrong token of a different length', 'Bearer short'],
      ['a token that is only a prefix of the real one', `Bearer ${token.slice(0, 5)}`],
      ['the right token under another scheme', `Basic ${token}`],
      ['the bare token with no scheme', token],
      ['an empty bearer value', 'Bearer '],
    ])('rejects %s', async (_name, header) => {
      const res = await get({ authorization: header });
      expect(res.status).toBe(401);
    });
  });
});
