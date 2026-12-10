import { EventEmitter } from 'events';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SpanStatusCode } from '@opentelemetry/api';
import { resources, tracing } from '@opentelemetry/sdk-node';
import { Test } from '@nestjs/testing';
import {
  APP_CLOSE_TIMEOUT_MS,
  MAX_TEXT_LENGTH,
  REDACTED_QUERY_PARAMS,
  RedactingSpanExporter,
  SHUTDOWN_TIMEOUT_MS,
  TRUNCATION_MARKER,
  createInstrumentations,
  redactPatterns,
  redactSpan,
  redactText as redactFull,
  registerShutdown,
  startTracing,
} from './tracing';

// Taken from the sdk-node re-exports so the spec needs no package beyond the declared ones.
const { resourceFromAttributes } = resources;
const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = tracing;

// Timing budget for the linear-time specs. The input to redactText is capped at
// MAX_TEXT_LENGTH (32 KB), and the adversarial inputs are that size. A linear
// scrub of one takes a few milliseconds; the quadratic patterns this guards
// against took 200 ms at half that size and seconds at 32 KB. 250 ms leaves a
// slow CI machine about fifty times the normal time, and still fails a pattern
// that rescans from every position.
const TIMING_BUDGET_MS = 250;

// The absolute budget alone passes a quadratic scan whose constant is small (a
// few tens of milliseconds at 32 KB), so the specs also compare the time of an
// input with the time of the same input cut to a quarter of its length. Linear
// work takes about four times as long; quadratic work takes about sixteen times.
// Best of several runs, and a few milliseconds of slack, keep a garbage
// collection pause from failing a linear scan.
const GROWTH_LIMIT = 8;
const GROWTH_SLACK_MS = 3;
const TIMING_RUNS = 5;

const timeOnce = (run: (text: string) => unknown, text: string) => {
  const start = process.hrtime.bigint();
  run(text);
  return Number(process.hrtime.bigint() - start) / 1e6;
};
// The best time of each input, measured in alternation after one warm-up run of
// each. Timing the two in separate blocks let CPU contention from parallel test
// workers land on one block only (a CI run measured a 32 KB input at 16 times its
// quarter while it scales linearly when run alone), so a ratio check failed on a
// busy runner. Alternating exposes both to the same load.
const bestOfInterleaved = (
  run: (text: string) => unknown,
  first: string,
  second: string,
): [number, number] => {
  run(first);
  run(second);
  let a = Infinity;
  let b = Infinity;
  for (let i = 0; i < TIMING_RUNS; i++) {
    a = Math.min(a, timeOnce(run, first));
    b = Math.min(b, timeOnce(run, second));
  }
  return [a, b];
};

// The time of `text` against the time of a baseline of the same length that the
// scan passes over in one step. A scan that starts again at every delimiter of
// `text` is several times slower, whatever its absolute time.
const expectNoSlowerThan = (
  run: (text: string) => unknown,
  text: string,
  baseline: string,
  factor: number,
) => {
  const [base, time] = bestOfInterleaved(run, baseline, text);
  expect(time).toBeLessThan(factor * base + GROWTH_SLACK_MS);
};

const expectLinear = (run: (text: string) => unknown, text: string) => {
  const quarter = text.slice(0, Math.floor(text.length / 4));
  const [small, large] = bestOfInterleaved(run, quarter, text);
  expect(large).toBeLessThan(TIMING_BUDGET_MS);
  expect(large).toBeLessThan(GROWTH_LIMIT * small + GROWTH_SLACK_MS);
};

// The pattern layer: the older describes below test its rules on URL-shaped
// input, which redactText would first redact structurally.
const redactText = redactPatterns;

describe('the timing check', () => {
  const text = 'a b '.repeat(MAX_TEXT_LENGTH / 4);

  it('passes work that grows with the length of the text', () => {
    expect(() => expectLinear((input) => input.split(' ').length, text)).not.toThrow();
  });

  // About 70 ms at 32 KB: well inside TIMING_BUDGET_MS, so only the growth
  // comparison can tell it from linear work.
  it('fails a quadratic scan with a small constant', () => {
    const quadratic = (input: string) => {
      let sum = 0;
      for (let i = 0; i < input.length; i++) for (let j = 0; j < i; j += 8) sum += j & 1;
      return sum;
    };
    expect(() => expectLinear(quadratic, text)).toThrow();
  });
});

describe('startTracing', () => {
  it('is a no-op when OTEL_EXPORTER_OTLP_ENDPOINT is unset', () => {
    expect(startTracing({}, {})).toBeUndefined();
  });

  it('is a no-op when OTEL_EXPORTER_OTLP_ENDPOINT is empty', () => {
    expect(startTracing({}, { OTEL_EXPORTER_OTLP_ENDPOINT: '' })).toBeUndefined();
  });

  // Proves startTracing hands the SDK a RedactingSpanExporter. Without it a
  // refactor could drop the wrapper and every other test here would stay green,
  // because they call RedactingSpanExporter directly.
  describe('exporter wiring', () => {
    const ENV = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' };

    const load = () => {
      const inner = {
        export: jest.fn((_spans: unknown, done: (r: { code: number }) => void) =>
          done({ code: 0 }),
        ),
        shutdown: jest.fn().mockResolvedValue(undefined),
        forceFlush: jest.fn().mockResolvedValue(undefined),
      };
      const NodeSDK = jest.fn().mockImplementation(() => ({ start: jest.fn() }));
      const OTLPTraceExporter = jest.fn().mockImplementation(() => inner);
      let tracing: typeof import('./tracing') | undefined;
      jest.isolateModules(() => {
        jest.doMock('@opentelemetry/sdk-node', () => ({
          ...jest.requireActual('@opentelemetry/sdk-node'),
          NodeSDK,
        }));
        jest.doMock('@opentelemetry/exporter-trace-otlp-http', () => ({ OTLPTraceExporter }));
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        tracing = require('./tracing');
      });
      return { tracing: tracing!, NodeSDK, OTLPTraceExporter, inner };
    };

    afterEach(() => {
      jest.dontMock('@opentelemetry/sdk-node');
      jest.dontMock('@opentelemetry/exporter-trace-otlp-http');
    });

    it('wraps the OTLP exporter in a RedactingSpanExporter', () => {
      const { tracing, NodeSDK, OTLPTraceExporter, inner } = load();

      tracing.startTracing({ instrumentations: [] }, ENV);

      expect(NodeSDK).toHaveBeenCalledTimes(1);
      const config = NodeSDK.mock.calls[0][0];
      expect(config.traceExporter).toBeInstanceOf(tracing.RedactingSpanExporter);
      expect(OTLPTraceExporter).toHaveBeenCalledTimes(1);
      expect((config.traceExporter as unknown as { inner: unknown }).inner).toBe(inner);
    });

    it('scrubs a span on its way through the exporter the SDK receives', () => {
      const { tracing, NodeSDK, inner } = load();
      tracing.startTracing({ instrumentations: [] }, ENV);
      const exporter = NodeSDK.mock.calls[0][0].traceExporter;
      const done = jest.fn();

      exporter.export(
        [{ name: 'GET /x?token=s3cret', attributes: { 'url.full': '/x?token=s3cret' } }],
        done,
      );

      expect(inner.export).toHaveBeenCalledTimes(1);
      const sent = JSON.stringify(inner.export.mock.calls[0][0]);
      expect(sent).toContain('token=REDACTED');
      expect(sent).not.toContain('s3cret');
      expect(done).toHaveBeenCalledWith({ code: 0 });
    });

    it('skips the wrapper only when a caller passes spanProcessors (test-only hook)', () => {
      const { tracing, NodeSDK } = load();

      tracing.startTracing({ spanProcessors: [], instrumentations: [] }, ENV);

      expect(NodeSDK.mock.calls[0][0].traceExporter).toBeUndefined();
    });
  });
});

describe('http instrumentation query redaction', () => {
  const httpInstrumentation = () => {
    const found = createInstrumentations().find(
      (i) => i.instrumentationName === '@opentelemetry/instrumentation-http',
    );
    if (!found) throw new Error('http instrumentation missing');
    return found.getConfig() as {
      redactedQueryParams?: string[];
      redactedQueryParamsServer?: string[];
    };
  };

  it('redacts the token query parameter on client and server spans', () => {
    const config = httpInstrumentation();
    expect(config.redactedQueryParams).toContain('token');
    expect(config.redactedQueryParamsServer).toContain('token');
  });

  // The whole list is pinned: a name added or dropped by accident fails here, and
  // the instrumentation must be given exactly this list for both directions.
  const EXPECTED_QUERY_PARAMS = [
    'token',
    'sig',
    'Signature',
    'AWSAccessKeyId',
    'X-Goog-Signature',
    'X-Amz-Signature',
    'X-Amz-Credential',
    'X-Amz-Security-Token',
    'password',
    'passwd',
    'pwd',
    'secret',
    'access_token',
    'refresh_token',
    'id_token',
    'api_key',
    'apikey',
    'key',
    'code',
    'client_secret',
    'authorization',
    'auth',
    'api-key',
    'x-api-key',
    'access-token',
    'refresh-token',
    'id-token',
    'client-secret',
    'private_key',
    'private-key',
    'jwt',
    'session',
    'sid',
  ];

  it('pins the full list of redacted query parameters', () => {
    expect(REDACTED_QUERY_PARAMS).toEqual(EXPECTED_QUERY_PARAMS);
  });

  it('gives the instrumentation exactly that list, for client and server spans', () => {
    const config = httpInstrumentation();
    expect(config.redactedQueryParams).toEqual(EXPECTED_QUERY_PARAMS);
    expect(config.redactedQueryParamsServer).toEqual(EXPECTED_QUERY_PARAMS);
  });
});

describe('redactText', () => {
  it.each(REDACTED_QUERY_PARAMS.filter((name) => name !== 'code'))('redacts the value of %s', (name) => {
    expect(redactText(`/path?page=1&${name}=abc123&limit=2`)).toBe(
      `/path?page=1&${name}=REDACTED&limit=2`,
    );
  });

  it('redacts a parameter at the start of a bare query string', () => {
    expect(redactText('token=abc&page=1')).toBe('token=REDACTED&page=1');
    expect(redactText('?token=abc')).toBe('?token=REDACTED');
  });

  it('redacts inside a longer message', () => {
    expect(redactText('connect failed for http://h/x?token=abc.def (ECONNREFUSED)')).toBe(
      'connect failed for http://h/x?token=REDACTED (ECONNREFUSED)',
    );
  });

  it('matches the parameter name case-insensitively', () => {
    expect(redactText('/x?Token=abc')).toBe('/x?Token=REDACTED');
  });

  it('leaves other parameters and look-alike names alone', () => {
    const text = '/x?page=1&tokens=2&design=3&tokenizer=4';
    expect(redactText(text)).toBe(text);
  });

  describe('names that end in a credential word', () => {
    const NAMES = [
      'accessToken',
      'refreshToken',
      'clientSecret',
      'dbPassword',
      'DB_PASSWORD',
      'db-password',
      'myPasswd',
      'mytoken',
      'csrf_token',
      'x-auth-token',
      'X-Csrf-Token',
      'x_api_key',
      'stripeApikey',
      'aws_private_key',
      'rsa-private-key',
      'user-credential',
      'Credential',
      'SECRET',
    ];

    it.each(NAMES)('redacts the value of %s in name=value form', (name) => {
      expect(redactText(`/x?page=1&${name}=abc123&limit=2`)).toBe(
        `/x?page=1&${name}=REDACTED&limit=2`,
      );
      expect(redactText(`${name}=abc123 done`)).toBe(`${name}=REDACTED done`);
    });

    it.each(NAMES)('redacts the value of %s in name: value form', (name) => {
      expect(redactText(`failed with ${name}: abc123, retry`)).toBe(
        `failed with ${name}: REDACTED, retry`,
      );
    });

    it.each(NAMES)('redacts the value of %s in a JSON key', (name) => {
      expect(redactText(`{"${name}":"abc123","keep":1}`)).toBe(`{"${name}":"REDACTED","keep":1}`);
      expect(redactText(`{'${name}': 'abc123'}`)).toBe(`{'${name}': 'REDACTED'}`);
    });

    it('redacts a command-line flag that ends in a credential word', () => {
      expect(redactText('node app.js --db-password=abc123 --port=80')).toBe(
        'node app.js --db-password=REDACTED --port=80',
      );
    });

    it('matches a prefix of up to 64 characters and no more', () => {
      const ok = `${'a'.repeat(64)}token`;
      expect(redactText(`/x?${ok}=abc123`)).toBe(`/x?${ok}=REDACTED`);
      const tooLong = `${'a'.repeat(65)}token`;
      expect(redactText(`/x?${tooLong}=abc123`)).toBe(`/x?${tooLong}=abc123`);
    });

    it('keeps names that only contain a credential word', () => {
      const text =
        '/x?tokens=1&tokenizer=2&secretary=3&passwords=4&credentials=5&tokenCount=6&keyboard=7';
      expect(redactText(text)).toBe(text);
      expect(redactText('tokenCount: 5, secretary: bob')).toBe('tokenCount: 5, secretary: bob');
    });

    it('does not redact a colon with no value after it', () => {
      expect(redactText('the accessToken: }')).toBe('the accessToken: }');
    });
  });

  describe('Authorization, whatever the scheme', () => {
    it.each([
      ['Authorization: Negotiate YIIabc123def', 'Authorization: REDACTED'],
      ['Authorization: token ghp_abc123def', 'Authorization: REDACTED'],
      ['Authorization: Bearer abc123def', 'Authorization: REDACTED'],
      ['authorization: AWS4-HMAC-SHA256 Credential=abc123/x, Signature=def456', 'authorization: REDACTED'],
      ['Authorization: Digest username="u", realm="r", response="abc123"', 'Authorization: REDACTED'],
      ['Authorization: Custom a b c abc123', 'Authorization: REDACTED'],
      ['Proxy-Authorization: Basic dXNlcjpwYXNz', 'Proxy-Authorization: REDACTED'],
      ['x-forwarded-authorization: Negotiate abc123', 'x-forwarded-authorization: REDACTED'],
    ])('redacts the whole value of %s', (text, expected) => {
      const out = redactText(text);
      expect(out).toBe(expected);
      expect(out).not.toContain('abc123');
    });

    it('stops at the end of the line', () => {
      expect(redactText('Authorization: Negotiate abc123\nHost: example.com')).toBe(
        'Authorization: REDACTED\nHost: example.com',
      );
    });

    it('redacts an unquoted value up to & or # in the name=value form', () => {
      expect(redactText('/x?authorization=Negotiate abc123 def&page=1')).toBe(
        '/x?authorization=REDACTED&page=1',
      );
      expect(redactText('/x?authorization=Bearer abc123#frag')).toBe(
        '/x?authorization=REDACTED#frag',
      );
      expect(redactText('/x?Authorization=token ghp_abc123&page=1')).toBe(
        '/x?Authorization=REDACTED&page=1',
      );
    });

    it('redacts a quoted value as one', () => {
      expect(redactText('{"authorization":"Negotiate abc123 def","keep":1}')).toBe(
        '{"authorization":"REDACTED","keep":1}',
      );
      expect(redactText(`authorization='token ghp_abc123' keep`)).toBe(
        `authorization='REDACTED' keep`,
      );
    });

    it('keeps look-alike names and a colon with no value', () => {
      expect(redactText('authorized: yes')).toBe('authorized: yes');
      expect(redactText('Authorization: ')).toBe('Authorization: ');
    });
  });

  describe('credential names', () => {
    const CREDENTIAL_NAMES = [
      'password',
      'passwd',
      'pwd',
      'secret',
      'access_token',
      'refresh_token',
      'id_token',
      'api_key',
      'apikey',
      'key',
      'client_secret',
      'authorization',
      'auth',
      'api-key',
      'x-api-key',
      'access-token',
      'refresh-token',
      'id-token',
      'client-secret',
      'jwt',
      'session',
      'sid',
    ];

    it('keeps code for the http instrumentation, but not in free text', () => {
      // An OAuth `?code=` is redacted by the URL rule and by the instrumentation.
      // In free text `code=P2002` is a Prisma error code, not a secret.
      expect(REDACTED_QUERY_PARAMS).toContain('code');
      const text = 'failed with code=P2002 and code: P2002 and {"code":"P2002"}';
      expect(redactText(text)).toBe(text);
      expect(redactFull('/cb?code=abc123&state=1')).toBe('/cb?code=REDACTED&state=REDACTED');
    });

    it('lists every credential name for the http instrumentation too', () => {
      expect(REDACTED_QUERY_PARAMS).toEqual(expect.arrayContaining(CREDENTIAL_NAMES));
    });

    it.each(CREDENTIAL_NAMES)('redacts the value of %s', (name) => {
      expect(redactText(`/x?page=1&${name}=abc123&limit=2`)).toBe(
        `/x?page=1&${name}=REDACTED&limit=2`,
      );
      expect(redactText(`/x?${name.toUpperCase()}=abc123`)).toBe(
        `/x?${name.toUpperCase()}=REDACTED`,
      );
    });

    it('keeps names that only contain a credential name', () => {
      const text =
        '/x?passwords=1&keyboard=2&barcode=3&authors=4&secrets=5&mykey=6&sessions=7&sidebar=8&jwts=9';
      expect(redactText(text)).toBe(text);
    });

    it.each([
      ['/cb#access_token=abc123&state=1', '/cb#access_token=REDACTED&state=1'],
      ['/cb#state=1&access_token=abc123', '/cb#state=1&access_token=REDACTED'],
      // An unquoted value runs to the next space, `&`, `#` or quote, and no
      // further stop is added for `] } , ;`: a secret may contain them, and the
      // rest of it would stay in the text. So the closing bracket goes too.
      ['failed [token=abc123] twice', 'failed [token=REDACTED twice'],
      ['body {token=abc123}', 'body {token=REDACTED'],
      ['a=1,token=abc123,b=2', 'a=1,token=REDACTED'],
      ['/x?x-api-key=abc123', '/x?x-api-key=REDACTED'],
      ['{"session":"abc123"}', '{"session":"REDACTED"}'],
      ['cookie sid=abc123; path=/', 'cookie sid=REDACTED path=/'],
    ])('redacts after the separators # [ { and ,: %s', (text, expected) => {
      const out = redactText(text);
      expect(out).toBe(expected);
      expect(out).not.toContain('abc123');
    });
  });

  describe('value shapes, whatever the name', () => {
    const JWT =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';

    it.each([
      ['Bearer abc.DEF-123_x~+/=', 'Bearer REDACTED'],
      ['bearer abc123', 'bearer REDACTED'],
      ['BEARER   abc123', 'BEARER   REDACTED'],
      ['Basic dXNlcjpwYXNz', 'Basic REDACTED'],
      ['basic dXNlcjpwYXNz==', 'basic REDACTED'],
    ])('redacts the credential in %s', (text, expected) => {
      expect(redactText(text)).toBe(expected);
    });

    it('redacts a credential inside a longer message', () => {
      expect(redactText('upstream said "Bearer abc123" (401)')).toBe(
        'upstream said "Bearer REDACTED" (401)',
      );
    });

    it('redacts a JWT under any name or none', () => {
      expect(redactText(`/x?jwt=${JWT}&page=1`)).toBe('/x?jwt=REDACTED&page=1');
      expect(redactText(`session ${JWT} expired`)).toBe('session REDACTED expired');
      expect(redactText(`Bearer ${JWT}`)).toBe('Bearer REDACTED');
    });

    it.each([
      ['key sk_JWT here', 'key REDACTED here'],
      ['key v1-JWT here', 'key REDACTED here'],
      ['/x?a=sk_JWT&page=1', '/x?a=REDACTED&page=1'],
      ['x_y-z_JWT', 'REDACTED'],
      ['path.JWT', 'path.REDACTED'],
    ])('redacts a JWT that follows a prefix in %s', (template, expected) => {
      const text = template.replace('JWT', JWT);
      const out = redactText(text);
      expect(out).toBe(expected);
      expect(out).not.toContain('eyJ');
    });

    it('does not take eyJ in the middle of a word for a JWT header', () => {
      const text = `see abceyJ.b.c and x${JWT.slice(0, 20)}.b.c`;
      expect(redactText(text)).toBe(text);
    });

    it('redacts a second JWT after a dot-joined first one', () => {
      const out = redactText(`${JWT}.${JWT}`);
      expect(out).not.toContain('eyJ');
    });

    it('redacts an unsecured JWT with an empty signature', () => {
      expect(redactText('x=eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.')).toBe('x=REDACTED');
    });

    it('redacts the whole value of authorization=Bearer <x>', () => {
      const out = redactText('/x?authorization=Bearer abc123&page=1');
      expect(out).not.toContain('abc123');
      expect(out).toBe('/x?authorization=REDACTED&page=1');
    });

    it('does not mistake ordinary dotted text for a JWT', () => {
      const text = 'see eyJ.only and a.b.c and version 1.2.3';
      expect(redactText(text)).toBe(text);
    });
  });
});

describe('redactText over-redaction', () => {
  it.each([
    'Basic authentication failed',
    'Basic Auth required',
    'basic settings page',
    'Basic info',
    'Basic realm',
  ])('keeps a word after Basic in %s', (text) => {
    expect(redactFull(text)).toBe(text);
  });

  it.each([
    ['Basic dXNlcjpwYXNz', 'Basic REDACTED'],
    ['Authorization header was Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ== end', 'Authorization header was Basic REDACTED end'],
    ['basic user1234 end', 'basic REDACTED end'],
  ])('still redacts a credential-like token after Basic in %s', (text, expected) => {
    expect(redactFull(text)).toBe(expected);
  });

  it('always redacts the word after Bearer', () => {
    expect(redactFull('Bearer token missing')).toBe('Bearer REDACTED missing');
  });

  describe('a name hidden by percent-encoding, with no ? in the text', () => {
    it.each([
      ['retry %74oken=abc123 now', 'retry token=REDACTED now'],
      ['a=1&%74oken=abc123', 'a=1&token=REDACTED'],
      ['%2574oken=abc123 x', 'token=REDACTED x'],
      ['msg %70assword%3Dhunter2 end', 'msg password=REDACTED end'],
    ])('redacts only the matched part of %s', (text, expected) => {
      const out = redactFull(text);
      expect(out).toBe(expected);
      expect(out).not.toMatch(/abc123|hunter2/);
    });

    // Pinned: the rest of the text is shown decoded, because the match is found
    // in the decoded view and the original positions are not tracked.
    it('pins that the rest of the text comes out decoded', () => {
      expect(redactFull('x%20y %74oken=abc123')).toBe('x y token=REDACTED');
    });

    // Pinned: with a ? in the text, everything after the first ? is replaced.
    it('pins the behaviour with a ? in the text', () => {
      expect(redactPatterns('/x?%74oken=abc123&a=1')).toBe('/x?REDACTED');
    });
  });
});

describe('redactText input cap', () => {
  it('control: keeps 32 KB of text whole and marks text one character longer', () => {
    const exact = 'a '.repeat(16 * 1024);
    expect(exact).toHaveLength(32 * 1024);
    expect(redactFull(exact)).toBe(exact);
    expect(redactFull(`${exact}a`)).toBe(`${exact}${TRUNCATION_MARKER}`);
  });

  it('keeps text up to the cap as it is', () => {
    const text = 'a'.repeat(MAX_TEXT_LENGTH);
    expect(redactFull(text)).toBe(text);
  });

  it('control: truncates longer text with a visible marker, and scrubs what it keeps', () => {
    const out = redactFull(`token=abc123 ${'x '.repeat(MAX_TEXT_LENGTH)}`);
    expect(out.startsWith('token=REDACTED x x')).toBe(true);
    expect(out.endsWith(TRUNCATION_MARKER)).toBe(true);
    // The cut falls between two words. `abc123` (6 characters) became REDACTED (8).
    expect(out.length).toBe(MAX_TEXT_LENGTH + 2 + TRUNCATION_MARKER.length);
    expect(out).not.toContain('abc123');
  });

  it('drops a single word that runs past the cap, whole', () => {
    expect(redactFull(`token=abc123 ${'x'.repeat(MAX_TEXT_LENGTH * 3)}`)).toBe(
      `token=REDACTED ${TRUNCATION_MARKER}`,
    );
    expect(redactFull('x'.repeat(MAX_TEXT_LENGTH * 2))).toBe(TRUNCATION_MARKER);
  });

  describe('a secret that straddles the cut', () => {
    // `keep` characters of the token stay before the cut, the rest is cut off.
    // The filler ends in a space, so the token starts a word.
    const straddling = (token: string, keep: number) => {
      const room = MAX_TEXT_LENGTH - keep;
      return `${' '.repeat(room % 2)}${'a '.repeat(Math.floor(room / 2))}${token} tail text`;
    };
    const GH = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

    it.each([
      ['userinfo', 'https://user:hunter2secret@host.example/path', 26, 'hunter2'],
      ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl', 40, 'eyJzdWIi'],
      ['GitHub token', `ghp_${GH}`, 12, 'ghp_A1b2'],
      ['Basic value', 'Basic dXNlcjpwYXNzd29yZA==', 11, 'dXNl'],
      ['Bearer value', 'Bearer abcdefghijklmnop', 11, 'abcd'],
      ['named value', 'password=hunter2secret', 14, 'hunt'],
    ])('does not leave the start of a %s', (_name, token, keep, fragment) => {
      const text = straddling(token, keep);
      // The cut really falls inside the token.
      expect(text.slice(MAX_TEXT_LENGTH - keep, MAX_TEXT_LENGTH + 2)).toBe(token.slice(0, keep + 2));
      const out = redactFull(text);
      expect(out).not.toContain(fragment);
      expect(out.endsWith(TRUNCATION_MARKER)).toBe(true);
      // The word the cut fell in is gone, and nothing else is.
      const wordStart = token.lastIndexOf(' ', keep) + 1;
      expect(out).toBe(`${text.slice(0, MAX_TEXT_LENGTH - keep + wordStart)}${TRUNCATION_MARKER}`);
    });

    it('control: keeps a token that ends exactly at the cut, scrubbed', () => {
      const out = redactFull(`${'a '.repeat((MAX_TEXT_LENGTH - 20) / 2)}token=hunter2secret more`);
      expect(out).toContain('token=REDACTED');
      expect(out).not.toContain('hunter2');
    });

    // The password holds a character that ends a word in other text (`&` `,` `;`
    // `|` `(` `)` and the quotes). Inside a URL the whole word goes, so no `user:pa`
    // is left, whether the cut falls after that character or just before it.
    it.each(['&', ',', ';', '|', '(', ')', "'", '"'].flatMap((c) => [[c, 1], [c, 0]] as const))(
      'does not leave the start of a URL password that holds %s (cut %i after the start)',
      (c, after) => {
        const token = `https://user:pa${c}ss1234word@host/x`;
        const text = straddling(token, 'https://user:pa'.length + after);
        expect(text.slice(MAX_TEXT_LENGTH - 15 - after, MAX_TEXT_LENGTH)).toBe(
          `https://user:pa${after === 1 ? c : ''}`,
        );
        const out = redactFull(text);
        expect(out).not.toContain('user:pa');
        expect(out.endsWith(`a ${TRUNCATION_MARKER}`)).toBe(true);
      },
    );

    it('drops a quoted URL from its scheme when the cut falls inside it', () => {
      const text = straddling(`"https://user:pa'ss1234word@host/x"`, 20);
      expect(redactFull(text).endsWith(`a "${TRUNCATION_MARKER}`)).toBe(true);
      expect(redactFull(text)).not.toContain('https');
    });

    // A text with no whitespace (minified JSON) is one word. The cut drops back to
    // the start of the URL it fell in, not to the start of the whole word.
    it.each([0, 1, 7, 20])('keeps the minified JSON before a URL the cut falls in (%i characters in)', (keep) => {
      const token = `https://user:pa'ss1234word@host/x`;
      const open = '{"p":"';
      const mid = '","u":"';
      const pad = MAX_TEXT_LENGTH - keep - open.length - mid.length;
      const text = `${open}${'x'.repeat(pad)}${mid}${token}","z":1}`;
      expect(text.slice(MAX_TEXT_LENGTH - keep, MAX_TEXT_LENGTH + 3)).toBe(token.slice(0, keep + 3));
      const head = text.slice(0, MAX_TEXT_LENGTH - keep);
      const out = redactFull(text);
      expect(out).toBe(`${head}${TRUNCATION_MARKER}`);
      expect(out).not.toContain('user:pa');
    });

    // The URL is read from its FIRST `://`: a `://` inside the userinfo is not the
    // start of another one.
    it.each([8, 12, 19, 20, 26])('goes back to the scheme of a URL whose userinfo holds :// (%i in)', (keep) => {
      const token = 'https://user:ab://cd@host/x';
      const pad = `${'x'.repeat(MAX_TEXT_LENGTH - keep - 1)},`;
      const text = `${pad}${token}","z":1}`;
      expect(text.slice(MAX_TEXT_LENGTH - keep, MAX_TEXT_LENGTH)).toBe(token.slice(0, keep));
      expect(redactFull(text)).toBe(`${pad}${TRUNCATION_MARKER}`);
    });

    // When the cut falls in a later field, after the URL has ended, the URL stays.
    it('keeps an earlier URL when the cut falls in a later non-URL field of the same word', () => {
      const head = '{"u":"https://h/x",';
      const field = '"k":"v",';
      const text = `${head}${field.repeat(Math.ceil(MAX_TEXT_LENGTH / field.length))}"z":"tail"}`;
      const cutText = text.slice(0, MAX_TEXT_LENGTH);
      expect(cutText.endsWith(',')).toBe(false);
      const lastBreak = Math.max(...[...`()[]{},;&|"'`].map((c) => cutText.lastIndexOf(c))) + 1;
      const out = redactFull(text);
      expect(out).toBe(`${cutText.slice(0, lastBreak)}${TRUNCATION_MARKER}`);
      expect(out.startsWith(head)).toBe(true);
      expect(out.length).toBeGreaterThan(MAX_TEXT_LENGTH - 20);
    });

    it('keeps the complete parts of a word that is not a URL, up to its last break', () => {
      const text = straddling('k1=v1&k2=v2&k3=v3', 14);
      expect(text.slice(MAX_TEXT_LENGTH - 14, MAX_TEXT_LENGTH)).toBe('k1=v1&k2=v2&k3');
      expect(redactFull(text).endsWith(`k1=v1&k2=v2&${TRUNCATION_MARKER}`)).toBe(true);
    });
  });

  describe('cutting twice', () => {
    const occurrences = (text: string) => text.split(TRUNCATION_MARKER).length - 1;

    it('control: gives the same text, with one marker', () => {
      const once = redactFull(`a b ${'c d '.repeat(MAX_TEXT_LENGTH)}`);
      expect(redactFull(once)).toBe(once);
      expect(occurrences(once)).toBe(1);
    });

    it('does not cut into a marker that an earlier cut left', () => {
      const text = `${'a '.repeat(MAX_TEXT_LENGTH / 2 - 3)}${TRUNCATION_MARKER}`;
      expect(text.length).toBeGreaterThan(MAX_TEXT_LENGTH);
      expect(redactFull(text)).toBe(text);
    });

    it('keeps one whole marker when a statement shrinks a little after the cut', () => {
      const span = {
        name: 'n',
        // Each `E'a'` becomes `?`, so the cut text ends nine characters short of the cap.
        attributes: { 'db.statement': `SELECT ${"E'a' ".repeat(3)}${'x '.repeat(MAX_TEXT_LENGTH)}` },
      };
      redactSpan(span as never);
      const out = String(span.attributes['db.statement']);
      expect(out.endsWith(TRUNCATION_MARKER)).toBe(true);
      expect(occurrences(out)).toBe(1);
      expect(out).not.toMatch(/\[TRUNCATE(?!D\])/);
    });
  });

  it('caps statements, URL attributes and the pattern layer too', () => {
    const big = `'a'`.repeat(MAX_TEXT_LENGTH);
    for (const [key, value] of [
      ['db.statement', `SELECT ${big}`],
      ['url.full', `https://h/x?${'a=1&'.repeat(MAX_TEXT_LENGTH)}`],
      ['app.note', 'y'.repeat(MAX_TEXT_LENGTH * 2)],
    ]) {
      const span = { name: 'n', attributes: { [key]: value } as Record<string, unknown> };
      redactSpan(span as never);
      const out = String(span.attributes[key]);
      expect(out.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH + TRUNCATION_MARKER.length);
      expect(out.endsWith(TRUNCATION_MARKER)).toBe(true);
    }
    const cut = redactPatterns('z'.repeat(MAX_TEXT_LENGTH * 2));
    expect(cut.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH + TRUNCATION_MARKER.length);
  });

  it('finishes quickly on a statement and a text of a megabyte', () => {
    const start = process.hrtime.bigint();
    redactFull('a b '.repeat(256 * 1024));
    const span = { name: 'n', attributes: { 'db.statement': "x = '1' ".repeat(128 * 1024) } };
    redactSpan(span as never);
    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(TIMING_BUDGET_MS * 2);
  });
});

describe('redactText with known secret shapes', () => {
  const GH = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

  it.each([
    ['key AKIAIOSFODNN7EXAMPLE used', 'key REDACTED used'],
    ['key ASIAIOSFODNN7EXAMPLE used', 'key REDACTED used'],
    [`token ghp_${GH} used`, 'token REDACTED used'],
    [`token gho_${GH} used`, 'token REDACTED used'],
    [`token ghs_${GH} used`, 'token REDACTED used'],
    [`token ghu_${GH} used`, 'token REDACTED used'],
    [`token github_pat_11ABCDEFG0${GH}_xyz used`, 'token REDACTED used'],
    ['pay sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc ok', 'pay REDACTED ok'],
    ['pay sk_test_' + '4eC39HqLyjWDarjtT1zdp7dc ok', 'pay REDACTED ok'],
    ['pay rk_live_' + '4eC39HqLyjWDarjtT1zdp7dc ok', 'pay REDACTED ok'],
    ['slack xoxb-1234567890-abcdefABCDEF end', 'slack REDACTED end'],
    ['slack xoxa-1234567890-abcdefABCDEF end', 'slack REDACTED end'],
    ['slack xoxp-1234567890-abcdefABCDEF end', 'slack REDACTED end'],
    ['slack xoxr-1234567890-abcdefABCDEF end', 'slack REDACTED end'],
    ['slack xoxs-1234567890-abcdefABCDEF end', 'slack REDACTED end'],
    [`("AKIAIOSFODNN7EXAMPLE")`, '("REDACTED")'],
  ])('redacts the shape in %s', (text, expected) => {
    expect(redactFull(text)).toBe(expected);
  });

  it.each([
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\nabc\n-----END PRIVATE KEY-----',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END RSA PRIVATE KEY-----',
    '-----BEGIN EC PRIVATE KEY-----\\nMIIEvQ\\n-----END EC PRIVATE KEY-----',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----',
    '-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\nlQOYBF8abc\n=x1yz\n-----END PGP PRIVATE KEY BLOCK-----',
  ])('redacts the PEM block %#', (pem) => {
    expect(redactFull(`failed to load ${pem} (bad)`)).toBe('failed to load REDACTED (bad)');
  });

  it('redacts a PEM block that is never closed through the end of the text', () => {
    expect(redactFull('x -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg and more')).toBe('x REDACTED');
  });

  it.each([
    '"token"::text = $1',
    'WHERE "password"::varchar IS NULL',
    'SELECT secret::text, api_key::bytea FROM t',
    'authorization::text',
    'x = "api_key"::text AND y::text',
  ])('does not read a :: cast in a SQL statement as a name: value pair in %s', (text) => {
    for (const key of ['db.statement', 'db.query.text']) {
      const span = { name: 'n', attributes: { [key]: `SELECT 1 FROM t WHERE ${text}` } };
      redactSpan(span as never);
      expect(span.attributes[key]).toBe(`SELECT ? FROM t WHERE ${text}`);
    }
  });

  // A comment in a statement is text, not SQL: `password::hunter2` in it is a
  // name: value pair as it is anywhere else.
  it.each([
    ['SELECT 1 /* password::hunter2 */', 'SELECT ? /* password:REDACTED */'],
    [`SELECT 1 ${'-'.repeat(2)} token::abc123
FROM t`, `SELECT ? ${'-'.repeat(2)} token:REDACTED
FROM t`],
    ['SELECT "token"::text /* token::abc123 */ FROM t', 'SELECT "token"::text /* token:REDACTED */ FROM t'],
  ])('still redacts a name::value inside a SQL comment in %j', (statement, expected) => {
    for (const key of ['db.statement', 'db.query.text']) {
      const span = { name: 'n', attributes: { [key]: statement } };
      redactSpan(span as never);
      expect(span.attributes[key]).toBe(expected);
    }
  });

  // A message that quotes a statement (it holds SELECT, INSERT, UPDATE, DELETE,
  // WHERE or FROM as a word) gets the same guard: `::` is a cast there.
  it.each([
    'error in SELECT "token"::text FROM users',
    'failed: SELECT authorization::text FROM t WHERE id = 1',
    'update failed: WHERE secret::text = $1',
    'select api_key::bytea from t',
  ])('does not read a :: cast in the SQL text of a message as a name: value pair in %s', (text) => {
    expect(redactFull(text)).toBe(text);
    const span = { name: 'n', events: [], attributes: { 'exception.message': text } };
    redactSpan(span as never);
    expect(span.attributes['exception.message']).toBe(text);
  });

  it('still redacts a secret in a message that quotes a statement', () => {
    expect(redactFull('SELECT "token"::text FROM t, password=hunter2')).toBe(
      'SELECT "token"::text FROM t, password=REDACTED',
    );
    expect(redactFull('FROM t token: abc123')).toBe('FROM t token: REDACTED');
  });

  // Pinned: a text that holds a SQL word reads every `::` as a cast.
  it('pins that a name::value next to a SQL word is left', () => {
    expect(redactFull('SELECT failed, password::hunter2')).toContain('hunter2');
  });

  // Outside a statement and with no SQL word the :: guard does not apply:
  // `password::hunter2` is a value after a colon, as it was before the cast rule.
  it.each([
    ['password::hunter2', 'password:REDACTED'],
    ['token::abc', 'token:REDACTED'],
    ['"token"::abc', '"token":REDACTED'],
    ['authorization::abc', 'authorization:REDACTED'],
  ])('control: still redacts %s in free text', (text, expected) => {
    expect(redactFull(text)).toBe(expected);
    const span = { name: 'n', attributes: { 'app.note': text } };
    redactSpan(span as never);
    expect(span.attributes['app.note']).toBe(expected);
  });

  it.each([
    ['token: abc123', 'token: REDACTED'],
    ['{"token": "abc123"}', '{"token": "REDACTED"}'],
    ['x "token" : abc123', 'x "token" : REDACTED'],
    ['authorization: abc123', 'authorization: REDACTED'],
  ])('control: still redacts a single colon in %s', (text, expected) => {
    expect(redactFull(text)).toBe(expected);
  });

  it('keeps a public key and a certificate', () => {
    const text = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
    expect(redactFull(text)).toBe(text);
    const pgpPublic = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nmQENBF8\n-----END PGP PUBLIC KEY BLOCK-----';
    expect(redactFull(pgpPublic)).toBe(pgpPublic);
  });

  it('redacts a PGP private key block that is never closed through the end of the text', () => {
    expect(redactFull('x -----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBF8abc')).toBe('x REDACTED');
  });

  it.each([
    'AKIAIOSFODNN7EXAMPL',
    'AKIAIOSFODNN7EXAMPLEX',
    'xAKIAIOSFODNN7EXAMPLE',
    'ghp_short',
    'sk_live_short',
    'xoxb-short',
    'xoxz-1234567890-abcdef',
    'task_ghp_ok',
  ])('keeps near misses: %s', (text) => {
    expect(redactFull(text)).toBe(text);
  });

  it.each([
    ['AKIA repeated', 'AKIA'.repeat(4096)],
    ['ghp_ repeated', 'ghp_'.repeat(4096)],
    ['xoxb- repeated', 'xoxb-'.repeat(3300)],
    ['PEM headers repeated', '-----BEGIN PRIVATE KEY-----'.repeat(620)],
    ['PEM headers with ends missing', '-----BEGIN PRIVATE KEY-----\n'.repeat(600)],
    ['dashes', '-'.repeat(16 * 1024)],
  ])('finishes in linear time on %s', (_name, text) => {
    expectLinear(redactFull, text);
  });
});

describe('redactText with URLs inside free text', () => {
  it.each([
    [
      'upstream GET https://api/y?sess=abc123 returned 502',
      'upstream GET https://api/y?sess=REDACTED returned 502',
    ],
    ['failed /search?q=hello&page=2 (404)', 'failed /search?q=REDACTED&page=2 (404)'],
    ['(https://h/x?a=1)', '(https://h/x?a=REDACTED)'],
    ['GET http://h/x?9f86d0 failed.', 'GET http://h/x?REDACTED failed.'],
    ['{"url":"https://h/x?a=1&b=2","n":1}', '{"url":"https://h/x?a=REDACTED&b=REDACTED","n":1}'],
    ['\\"https://h/x?a=1\\"', '\\"https://h/x?a=REDACTED\\"'],
    ['see https://h/cb#access_token=abc now', 'see https://h/cb#REDACTED now'],
    ['at https://h/x;jsessionid=A1/y done', 'at https://h/x;jsessionid=REDACTED/y done'],
    ['url=/x?k=v&z=1', 'url=/x?k=REDACTED&z=REDACTED'],
    ['a http://h/x?a=1 and https://h/y?b=2 end', 'a http://h/x?a=REDACTED and https://h/y?b=REDACTED end'],
    ['connect redis://:hunter2@cache:6379/0 refused', 'connect redis://REDACTED:REDACTED@cache:6379/0 refused'],
  ])('redacts the URL in %s', (text, expected) => {
    const out = redactFull(text);
    expect(out).toBe(expected);
    expect(redactFull(out)).toBe(out);
  });

  describe('userinfo', () => {
    it.each([
      [
        'clone https://ghp_AbC123@github.com/org/repo.git failed',
        'clone https://REDACTED@github.com/org/repo.git failed',
      ],
      ['at ssh://git@host/repo ok', 'at ssh://REDACTED@host/repo ok'],
      ['https://user:p?a#ss@host/x', 'https://REDACTED/x'],
      ['https://user:pa?ss@host', 'https://REDACTED'],
      ['https://h?e=a@b.com&x=hunter2/y', 'https://REDACTED/y'],
      ['https://u:p%40ss@h/x', 'https://REDACTED:REDACTED@h/x'],
      ['(https://tok@h/x)', '(https://REDACTED@h/x)'],
    ])('redacts the userinfo in %s', (text, expected) => {
      const out = redactFull(text);
      expect(out).toBe(expected);
      expect(redactFull(out)).toBe(out);
    });

    it('stops at whitespace, so an address after a URL is not taken', () => {
      expect(redactFull('see https://h/x and mail me@example.com')).toBe(
        'see https://h/x and mail me@example.com',
      );
      expect(redactFull('mail me@example.com')).toBe('mail me@example.com');
    });

    // The userinfo ends at the first `/` after the scheme, so an `@` later in the
    // path or the query is not userinfo.
    it('does not take an @ after the first slash for userinfo', () => {
      expect(redactFull('GET https://h/x?email=a@b.com failed')).toBe(
        'GET https://h/x?email=REDACTED failed',
      );
      expect(redactFull('GET ftp://host/file@2x.png')).toBe('GET ftp://host/file@2x.png');
      expect(redactFull('open /go/https://h/@scope/x now')).toBe('open /go/https://h/@scope/x now');
    });

    // Pinned: a password with a raw `/` is not found (a URL cannot hold one).
    it('pins that a password with a raw slash is not found', () => {
      expect(redactFull('https://user:pa/ss@h/x')).toContain('pa/ss');
    });
  });

  describe('a path with a query after a colon, a comma or a pipe, or with commas and parentheses', () => {
    it.each([
      ['GET:/x?a=1 failed', 'GET:/x?a=REDACTED failed'],
      ['url:/x?a=1&b=2', 'url:/x?a=REDACTED&b=REDACTED'],
      ['paths a,/x?a=1 end', 'paths a,/x?a=REDACTED end'],
      ['x|/x?a=1 end', 'x|/x?a=REDACTED end'],
      ['see /files/a,b(1)/x?a=1 now', 'see /files/a,b(1)/x?a=REDACTED now'],
      ['(/files/(v2)/x?a=1)', '(/files/(v2)/x?a=REDACTED)'],
      ['GET /list?page=2&q=abc,def', 'GET /list?page=2&q=REDACTED'],
    ])('redacts the query in %s', (text, expected) => {
      const out = redactFull(text);
      expect(out).toBe(expected);
      expect(redactFull(out)).toBe(out);
    });

    it.each([
      'ratio a:/b? ok',
      'note:/x ok',
      'a,/b is a path',
      `see /${'a'.repeat(600)}?a=1`,
    ])('control: leaves %s alone', (text) => {
      expect(redactFull(text)).toBe(text);
    });
  });

  it('keeps the allowlisted paging values inside a URL in free text', () => {
    expect(redactFull('GET /list?page=2&limit=10&q=abc failed')).toBe(
      'GET /list?page=2&limit=10&q=REDACTED failed',
    );
  });

  it.each([
    'see /docs/intro for help',
    'ratio 1/2? maybe',
    'a/b?c is not a URL',
    'GET https://h:8080/a/b failed',
    'the path /a/b is fine',
    'what? /x',
    'host://only',
  ])('leaves text that holds no URL query alone: %s', (text) => {
    expect(redactFull(text)).toBe(text);
  });

  it.each([
    ['slash and equals repeated', '/a='.repeat(6000)],
    ['slash and comma repeated', '/a,'.repeat(6000)],
    ['slash and space repeated', '/a '.repeat(6000)],
    ['URLs repeated', 'http://a?x=1 '.repeat(1200)],
    ['scheme separators repeated', '://'.repeat(5500)],
    ['scheme characters then a lone slash', 'a.'.repeat(8000) + '//'],
    ['one very long query', 'http://h/x?' + 'a=1&'.repeat(4000)],
    ['paths with a question mark repeated', '/a?'.repeat(5500)],
    ['colon and slash repeated', ':/'.repeat(16384)],
    ['parenthesis and slash repeated', '(/'.repeat(16384)],
    ['pipe and slash repeated', '|/'.repeat(16384)],
    ['comma and slash repeated', ',/'.repeat(16384)],
    ['paths with commas and a question mark repeated', '/a,(b)?'.repeat(4000)],
  ])('finishes in linear time on %s', (_name, text) => {
    expectLinear(redactFull, text);
  });

  // Every `/` after one of these characters can start a path, so a scan that
  // reads up to 512 characters from each of them is far slower than the same
  // length of `a/`, where no `/` can start one.
  describe.each([
    ['free text', (text: string) => redactFull(text)],
    [
      'url.path',
      (text: string) => redactSpan({ name: 'n', attributes: { 'url.path': text } } as never),
    ],
    [
      'exception.message',
      (text: string) =>
        redactSpan({ name: 'n', events: [{ name: 'e', attributes: { 'exception.message': text } }] } as never),
    ],
  ])('in %s', (_where, run) => {
    it.each([':/', '(/', '|/', ',/'])('control: is no slower on %s repeated than on a/ repeated', (unit) => {
      expectNoSlowerThan(run, unit.repeat(16384), 'a/'.repeat(16384), 3);
    });
  });

  it('control: still finds a path that starts after each of those characters', () => {
    for (const lead of [':', '(', '|', ',']) {
      expect(redactFull(`x ${lead}/p/q?a=1 y`)).toBe(`x ${lead}/p/q?a=REDACTED y`);
    }
  });
});

describe('redactText with URL userinfo', () => {
  it.each([
    ['https://user:pass@host/x?page=1', 'https://REDACTED:REDACTED@host/x?page=1'],
    ['redis://default:s3cret@cache:6379', 'redis://REDACTED:REDACTED@cache:6379'],
    [
      'postgresql://app:pw@db:5432/app?sslmode=require',
      'postgresql://REDACTED:REDACTED@db:5432/app?sslmode=require',
    ],
    ['amqp+tls://u:p%40ss@mq/vhost', 'amqp+tls://REDACTED:REDACTED@mq/vhost'],
    ['HTTP://User:Pass@host', 'HTTP://REDACTED:REDACTED@host'],
  ])('redacts the userinfo of %s', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it('redacts a password that contains @', () => {
    const out = redactText('https://user:p@ss@host/x');
    expect(out).toBe('https://REDACTED:REDACTED@host/x');
    expect(out).not.toContain('ss');
  });

  it('redacts a URL inside a longer message', () => {
    expect(redactText('connect ECONNREFUSED redis://default:s3cret@cache:6379 (retry)')).toBe(
      'connect ECONNREFUSED redis://REDACTED:REDACTED@cache:6379 (retry)',
    );
  });

  it('leaves URLs without userinfo alone', () => {
    for (const text of [
      'http://host:8080/x',
      'http://host/x?email=a@b.com',
      'mail me at a@b.com',
    ]) {
      expect(redactText(text)).toBe(text);
    }
  });

  // An `@` after a `?` or `#` in the host part is ambiguous (a raw `?` in a
  // password, or a query that holds an address): the whole host part goes.
  it.each([
    ['http://host:8080?email=a@b.com', 'http://REDACTED'],
    ['https://h?e=a@b.com&x=hunter2/y', 'https://REDACTED/y'],
    ['https://user:pa?ss@host', 'https://REDACTED'],
  ])('redacts the whole host part of %s', (text, expected) => {
    expect(redactFull(text)).toBe(expected);
  });

  it('scrubs the userinfo in span attributes', () => {
    const span = { name: 'n', attributes: { 'url.full': 'https://u:p@host/x' } };
    redactSpan(span as never);
    expect(span.attributes['url.full']).toBe('https://REDACTED:REDACTED@host/x');
  });
});

describe('redactText with percent-encoded input', () => {
  it('redacts the query of a percent-encoded key', () => {
    const out = redactText('/x?%74oken=abc123&page=1');
    expect(out).toBe('/x?REDACTED');
    expect(out).not.toContain('abc123');
  });

  it('redacts a sensitive parameter nested in an encoded next= URL', () => {
    const out = redactText('/login?next=%2Fx%3Ftoken%3Dabc123&page=1');
    expect(out).toBe('/login?REDACTED');
    expect(out).not.toContain('abc123');
  });

  it('handles upper and lower case hex digits', () => {
    expect(redactText('/x?%70assword=abc')).toBe('/x?REDACTED');
    expect(redactText('/x?%7Eok=1&a%26token%3Dabc')).toBe('/x?REDACTED');
  });

  it('redacts a key that is encoded twice', () => {
    expect(redactText('/x?%2574oken=abc123')).toBe('/x?REDACTED');
  });

  describe('auth scheme words', () => {
    it('redacts an encoded Bearer credential in place', () => {
      const out = redactText('/x?h=Bearer%20abc123&page=1');
      expect(out).toBe('/x?h=Bearer%20REDACTED&page=1');
      expect(out).not.toContain('abc123');
    });

    it('redacts a Bearer credential joined with + or a twice-encoded space', () => {
      expect(redactText('/x?h=Bearer+abc123&page=1')).toBe('/x?h=Bearer+REDACTED&page=1');
      expect(redactText('/x?h=Bearer%2520abc123&page=1')).toBe('/x?h=Bearer%2520REDACTED&page=1');
    });

    it('redacts an encoded Basic credential that looks like base64', () => {
      const out = redactText('/x?h=Basic%20dXNlcjpwYXNz&page=1');
      expect(out).toBe('/x?h=Basic%20REDACTED&page=1');
      expect(out).not.toContain('dXNlcjpwYXNz');
    });

    it.each([
      ['/x?h=Bearer%20abc%2Fdef&page=1', '/x?h=Bearer%20REDACTED&page=1'],
      ['/x?h=Bearer%20abc%2fdef%2Bghi%3D%3D&page=1', '/x?h=Bearer%20REDACTED&page=1'],
      ['/x?h=Bearer%20abc%252Fdef&page=1', '/x?h=Bearer%20REDACTED&page=1'],
      ['/x?h=Basic%20dXNl%2FcjpwYXNz&page=1', '/x?h=Basic%20REDACTED&page=1'],
    ])('redacts a credential that holds an encoded / + or = (%s)', (text, expected) => {
      const out = redactText(text);
      expect(out).toBe(expected);
      expect(out).not.toMatch(/def|ghi|cjpw/);
    });

    it.each([
      ['/x?h=%20Bearer%20abc123&page=1', '/x?h=%20Bearer%20REDACTED&page=1'],
      ['/x?h=%22Bearer%20abc123%22', '/x?h=%22Bearer%20REDACTED%22'],
      ['/x?h=%7BBearer%20abc123%7D', '/x?h=%7BBearer%20REDACTED%7D'],
      [
        '/x?hdr=%7B%22a%22%3A%22Bearer%20abc123%22%7D',
        '/x?hdr=%7B%22a%22%3A%22Bearer%20REDACTED%22%7D',
      ],
      ['/x?h=%22Bearer abc123', '/x?h=%22Bearer REDACTED'],
      ['/x?h=%20Bearer%20abc%2Fdef', '/x?h=%20Bearer%20REDACTED'],
      ['/x?h=%20Basic%20dXNlcjpwYXNz', '/x?h=%20Basic%20REDACTED'],
    ])('finds the scheme word after a percent escape (%s)', (text, expected) => {
      const out = redactText(text);
      expect(out).toBe(expected);
      expect(out).not.toMatch(/abc123|dXNl|%2Fdef/);
    });

    it('still needs the scheme word to start a word', () => {
      expect(redactText('/x?h=notBearer%20abc123')).toBe('/x?h=notBearer%20abc123');
      expect(redactText('notBearer abc123')).toBe('notBearer abc123');
    });

    it.each(['Information', 'Documentation', 'Authentication', 'Settings', 'Usage'])(
      'keeps a capitalised word after Basic (%s)',
      (word) => {
        expect(redactText(`/docs/Basic%20${word}`)).toBe(`/docs/Basic%20${word}`);
        expect(redactText(`/x?q=Basic%20${word}&p=1`)).toBe(`/x?q=Basic%20${word}&p=1`);
      },
    );

    it.each(['dXNlcjpwYXNz', 'dXNlcjpw', 'dXNlcjpwYXNzd29yZA', 'QWxhZGRpbjpvcGVuIHNlc2FtZQ=='])(
      'redacts a base64 value after Basic (%s)',
      (token) => {
        const out = redactText(`/x?h=Basic%20${token}&page=1`);
        expect(out).toBe('/x?h=Basic%20REDACTED&page=1');
      },
    );

    it('does not blank a route that merely contains the word Basic', () => {
      expect(redactText('/docs/Basic%20auth')).toBe('/docs/Basic%20auth');
      expect(redactText('GET /docs/Basic%20auth')).toBe('GET /docs/Basic%20auth');
    });

    it('does not wipe a query whose value is ordinary text after the word basic', () => {
      const text = '/search?q=basic%20income&page=2';
      expect(redactText(text)).toBe(text);
    });

    it('still redacts a real Bearer token in an error message', () => {
      const out = redactText('upstream rejected "Bearer abc123def456" with 401');
      expect(out).toBe('upstream rejected "Bearer REDACTED" with 401');
    });

    it('still blanks the query for a hidden name next to a scheme word', () => {
      expect(redactText('/x?basic%20income=1&%74oken=abc123')).toBe('/x?REDACTED');
    });
  });

  // Deliberate change (round 9): with no `?` to cut at, only the match is
  // redacted. The text then comes out decoded.
  it('redacts only the matched part when there is no query string', () => {
    expect(redactText('%74oken=abc123')).toBe('token=REDACTED');
  });

  it('redacts the whole text when the encoded match is before the query string', () => {
    expect(redactText('/p;%74oken=abc123/x?a=1')).toBe('REDACTED');
  });

  it('does not throw on malformed percent sequences', () => {
    expect(() => redactText('/x?a=%E0%A4%A&b=%&c=%zz')).not.toThrow();
    expect(redactText('/x?a=%E0%A4%A&keep=%')).toBe('/x?a=%E0%A4%A&keep=%');
  });

  it('still decodes the valid sequences next to a malformed one', () => {
    expect(redactText('/x?bad=%E0%A4%A&%74oken=abc123')).toBe('/x?REDACTED');
    expect(redactText('/x?%74oken=abc123&bad=%E0%A4%A')).toBe('/x?REDACTED');
  });

  it('leaves harmless encoded text alone', () => {
    const text = '/x?q=hello%20world&path=%2Fa%2Fb&page=1';
    expect(redactText(text)).toBe(text);
  });

  it('keeps the rest of the query when a plain match was already redacted', () => {
    expect(redactText('/x?token=abc123&q=a%20b')).toBe('/x?token=REDACTED&q=a%20b');
  });

  it('is idempotent', () => {
    for (const text of [
      '/x?token=abc&page=1',
      '/x?%74oken=abc',
      '/login?next=%2Fx%3Ftoken%3Dabc',
      'Bearer abc.def',
      '/x?authorization=Bearer abc',
    ]) {
      const once = redactText(text);
      expect(redactText(once)).toBe(once);
    }
  });
});

describe('redactText with quoted, JSON and colon forms', () => {
  it.each([
    ["password='hunter2'", "password='REDACTED'"],
    ['password="hunter2"', 'password="REDACTED"'],
    ["/x?pwd='a b c'&page=1", "/x?pwd='REDACTED'&page=1"],
    ['/x?secret="a&b"&page=1', '/x?secret="REDACTED"&page=1'],
    ['"token"="abc123"', '"token"="REDACTED"'],
    ['/x?token=&page=1', '/x?token=REDACTED&page=1'],
  ])('redacts the quoted value in %s', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it('does not leave an unterminated quoted value behind', () => {
    const out = redactText("failed password='hunter2 for user");
    expect(out).not.toContain('hunter2');
    expect(out).toBe("failed password='REDACTED for user");
  });

  it.each([
    ['{"password":"x","user":"u"}', '{"password":"REDACTED","user":"u"}'],
    ['{"user":"u","password": "x"}', '{"user":"u","password": "REDACTED"}'],
    ['{"password": 12345, "a": 1}', '{"password": REDACTED, "a": 1}'],
    ['{"token":null}', '{"token":REDACTED}'],
    ["{'access_token': 'abc'}", "{'access_token': 'REDACTED'}"],
    ['{"api_key":"k","code":"c"}', '{"api_key":"REDACTED","code":"c"}'],
  ])('redacts the JSON value in %s', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each([
    ['password: hunter2', 'password: REDACTED'],
    ['login failed, password: hunter2; user: bob', 'login failed, password: REDACTED; user: bob'],
    ['token : abc123', 'token : REDACTED'],
    ['Secret:abc123 next', 'Secret:REDACTED next'],
    ['password: "two words"', 'password: "REDACTED"'],
  ])('redacts the value in %s', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each([
    ['password: x', 'password: REDACTED'],
    ['passwd: x', 'passwd: REDACTED'],
    ['secret: x', 'secret: REDACTED'],
    ['token: x', 'token: REDACTED'],
    ['api_key: x', 'api_key: REDACTED'],
    ['apikey: x', 'apikey: REDACTED'],
    ['api-key: x', 'api-key: REDACTED'],
    ['authorization: x', 'authorization: REDACTED'],
    ['access_token: x', 'access_token: REDACTED'],
    ['refresh_token: x', 'refresh_token: REDACTED'],
    ['client_secret: x', 'client_secret: REDACTED'],
    ['private_key: x', 'private_key: REDACTED'],
    ['private-key=x', 'private-key=REDACTED'],
  ])('keeps the colon form for the strong name in %s', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it.each([
    "connect failed { code: 'ECONNREFUSED', errno: -111 }",
    'Error: { code: ECONNREFUSED }',
    'code: 404',
    'key: value',
    'session: expired',
    'sid: 12',
    'auth: failed',
    'sig: ok',
    '/x?q=a%20code%3A123',
    '/x?q=session%3A%20expired&page=2',
  ])('does not treat the plain word in %s as a credential name', (text) => {
    expect(redactText(text)).toBe(text);
  });

  it.each([
    ["{'key': 'k'}", "{'key': 'REDACTED'}"],
    ['{"session": "s", "sid": "1"}', '{"session": "REDACTED", "sid": "REDACTED"}'],
  ])('still redacts a quoted JSON key of any listed name in %s', (text, expected) => {
    expect(redactText(text)).toBe(expected);
  });

  it('still redacts the equals form of a weak name', () => {
    expect(redactText('/x?key=k&session=s&sid=1&auth=a')).toBe(
      '/x?key=REDACTED&session=REDACTED&sid=REDACTED&auth=REDACTED',
    );
  });

  it.each([
    ['\\"password\\":\\"x\\"', '\\"password\\":\\"REDACTED\\"'],
    ['{\\"token\\": \\"abc123\\", \\"a\\": 1}', '{\\"token\\": \\"REDACTED\\", \\"a\\": 1}'],
    ['"body":"{\\"secret\\":\\"abc123\\"}"', '"body":"{\\"secret\\":\\"REDACTED\\"}"'],
    ['\\"password\\"=\\"abc123\\"', '\\"password\\"=\\"REDACTED\\"'],
  ])('redacts a JSON value whose quotes are escaped in %s', (text, expected) => {
    const out = redactText(text);
    expect(out).toBe(expected);
    expect(out).not.toContain('abc123');
  });

  it.each([
    ['{"token":["a","b"]}', '{"token":[REDACTED]}'],
    ['{"token": ["a b", "c"], "n": 1}', '{"token": [REDACTED], "n": 1}'],
    ['{"tokens":["x"],"token":["b","c"]}', '{"tokens":["x"],"token":[REDACTED]}'],
    ['{"password":["x"]}', '{"password":[REDACTED]}'],
    ['/x?token=["a","b"]&page=1', '/x?token=[REDACTED]&page=1'],
    ['{"token":["a","b"', '{"token":[REDACTED'],
  ])('redacts every element of an array value in %s', (text, expected) => {
    const out = redactText(text);
    expect(out).toBe(expected);
    expect(out).not.toMatch(/"[abc]"/);
  });

  it('only takes the first word of an unquoted colon value (a known limit)', () => {
    // A space also ends an ordinary value (`password: x, user: y`), so the rest
    // of `password: my secret` stays in the text. Quote it to hide all of it.
    expect(redactText('password: my secret')).toBe('password: REDACTED secret');
    expect(redactText('password: "my secret"')).toBe('password: "REDACTED"');
  });

  it('redacts an Authorization header written as text', () => {
    const out = redactText('Authorization: Bearer abc123');
    expect(out).toBe('Authorization: REDACTED');
  });

  it('keeps URL schemes and look-alike names', () => {
    for (const text of [
      'auth://host/path',
      'see http://host:8080/x?page=1',
      'passwords: 1',
      'keyboard: qwerty',
      'status: 500',
    ]) {
      expect(redactText(text)).toBe(text);
    }
  });

  it('is idempotent on the new forms', () => {
    for (const text of ["password='x'", '{"password": "x"}', 'password: x']) {
      const once = redactText(text);
      expect(redactText(once)).toBe(once);
    }
  });
});

describe('redactText on adversarial input', () => {
  // About 16 KB each. A pattern that rescans from every start position takes
  // 200 ms or more on these; a linear one takes about a millisecond.
  const SIZE = MAX_TEXT_LENGTH;

  const inputs: Record<string, string> = {
    'JWT header repeated': '/' + 'eyJ'.repeat(Math.ceil(SIZE / 3)),
    'JWT header and dots': '/' + 'eyJa.'.repeat(Math.ceil(SIZE / 5)),
    'scheme characters with dashes': '/' + 'a-'.repeat(SIZE / 2),
    'scheme characters with dots': '/' + 'a.'.repeat(SIZE / 2),
    'scheme then userinfo colons': 'http://' + 'a:'.repeat(SIZE / 2),
    'repeated schemes': 'http://'.repeat(Math.ceil(SIZE / 7)),
    'Bearer repeated': 'Bearer '.repeat(Math.ceil(SIZE / 7)),
    'Bearer then whitespace': 'Bearer' + ' '.repeat(SIZE),
    'Basic then tabs': 'Basic' + '\t'.repeat(SIZE),
    'Bearer then encoded spaces': 'Bearer' + '%20'.repeat(Math.ceil(SIZE / 3)),
    'Bearer then pluses': 'Bearer' + '+'.repeat(SIZE),
    'Bearer encoded spaces repeated': 'Bearer%20'.repeat(Math.ceil(SIZE / 9)),
    'JWT header and underscores': '/' + 'eyJ_'.repeat(Math.ceil(SIZE / 4)),
    'JWT header and dashes': '/' + 'eyJ-'.repeat(Math.ceil(SIZE / 4)),
    'JWT header, underscores and dots': '/' + 'eyJ_a.'.repeat(Math.ceil(SIZE / 6)),
    'prefixes then a lone dot': 'sk_'.repeat(Math.ceil(SIZE / 3)) + '.a',
    'array openers repeated': 'token=['.repeat(Math.ceil(SIZE / 7)),
    'array openers in JSON': '{"token":['.repeat(Math.ceil(SIZE / 10)),
    'escaped quotes repeated': '\\"password\\":\\"'.repeat(Math.ceil(SIZE / 14)),
    'Bearer then encoded slashes': 'Bearer%20' + '%2F'.repeat(Math.ceil(SIZE / 3)),
    'Bearer then escapes without a tail': 'Bearer%20' + '%25'.repeat(Math.ceil(SIZE / 3)),
    'Bearer then mixed escapes repeated': 'Bearer%20a%2F'.repeat(Math.ceil(SIZE / 13)),
    'parameters repeated': '?token=a&'.repeat(Math.ceil(SIZE / 9)),
    'parameter names without a value': '&token'.repeat(Math.ceil(SIZE / 6)),
    'quoted name then whitespace': '"password"' + ' '.repeat(SIZE),
    'names with colons repeated': 'token: '.repeat(Math.ceil(SIZE / 7)),
    'unterminated quotes': "password='".repeat(Math.ceil(SIZE / 10)),
    'percent escapes': '/x?' + '%41'.repeat(Math.ceil(SIZE / 3)),
    'suffix names without a value': '&accessToken'.repeat(Math.ceil(SIZE / 12)),
    'names of 64 characters then a separator': `${'a'.repeat(63)} `.repeat(Math.ceil(SIZE / 64)),
    'names of 70 characters ending in token': `&${'a'.repeat(65)}token`.repeat(Math.ceil(SIZE / 71)),
    'suffix words run together': ' ' + 'tokensecretpassword'.repeat(Math.ceil(SIZE / 19)),
    'dashed names repeated': '&x-' + 'a-'.repeat(SIZE / 2),
    'Authorization repeated': 'Authorization: '.repeat(Math.ceil(SIZE / 15)),
    'Authorization equals repeated': 'authorization='.repeat(Math.ceil(SIZE / 14)),
    'Authorization then spaces': 'Authorization:' + ' '.repeat(SIZE),
    'prefixed Authorization repeated': '&x-authorizatio'.repeat(Math.ceil(SIZE / 15)),
  };

  it.each(Object.keys(inputs))('finishes in linear time on %s', (name) => {
    expect(inputs[name].length).toBeGreaterThanOrEqual(SIZE);
    expectLinear(redactFull, inputs[name]);
  });
});

describe('redactSpan', () => {
  const SECRET = 'jwt-secret-value-123';

  it('scrubs the name, attributes, events, links and status message', () => {
    const span = {
      name: `GET /x?token=${SECRET}`,
      attributes: {
        'url.full': `/x?token=${SECRET}&keep=1`,
        'url.query': `?token=${SECRET}`,
        list: [`a?token=${SECRET}`, 'b'],
        count: 3,
        flag: true,
      },
      events: [
        {
          name: `exception for ?token=${SECRET}`,
          attributes: {
            'exception.message': `failed /x?token=${SECRET}`,
            'exception.stacktrace': `Error: boom\n at /x?token=${SECRET}`,
          },
        },
      ],
      links: [{ attributes: { 'url.full': `/y?sig=${SECRET}` } }],
      status: { code: 2, message: `bad /x?token=${SECRET}` },
    };

    redactSpan(span as never);

    expect(JSON.stringify(span)).not.toContain(SECRET);
    expect(span.attributes['url.full']).toBe('/x?token=REDACTED&keep=REDACTED');
    expect(span.attributes.list).toEqual(['a?token=REDACTED', 'b']);
    expect(span.attributes.count).toBe(3);
    expect(span.attributes.flag).toBe(true);
    expect(span.status.code).toBe(2);
  });

  it('tolerates a span with no attributes, events, links or status message', () => {
    const span = { name: 'plain' };
    expect(() => redactSpan(span as never)).not.toThrow();
    expect(span.name).toBe('plain');
  });
});

// URL attributes are redacted by their structure: every query value goes, the
// names stay, so no list of credential names has to be right.
describe('redactSpan URL attributes', () => {
  const redactAttribute = (key: string, value: unknown) => {
    const span = { name: 'n', attributes: { [key]: value } as Record<string, unknown> };
    redactSpan(span as never);
    return span.attributes[key];
  };

  it.each([
    ['url.full', 'https://h/x?accessToken=abc&n=2', 'https://h/x?accessToken=REDACTED&n=REDACTED'],
    ['http.url', 'http://h:3000/x?refreshToken=abc&n=2', 'http://h:3000/x?refreshToken=REDACTED&n=REDACTED'],
    ['http.target', '/x?accessToken=abc&n=2', '/x?accessToken=REDACTED&n=REDACTED'],
    ['url.original', '/x?csrf_token=abc&q=a%20b', '/x?csrf_token=REDACTED&q=REDACTED'],
    ['url.full', 'https://h/x?a=1;b=2', 'https://h/x?a=REDACTED;b=REDACTED'],
    ['url.full', 'https://h/x?flag&a=1&empty=', 'https://h/x?REDACTED&a=REDACTED&empty='],
    ['url.full', 'https://h/x?next=%2Fy%3Ftoken%3Dabc', 'https://h/x?next=REDACTED'],
    ['url.full', 'https://h/x?a=b=c', 'https://h/x?a=REDACTED'],
  ])('redacts every query value of %s (%s)', (key, value, expected) => {
    const out = redactAttribute(key, value);
    expect(out).toBe(expected);
    expect(String(out)).not.toMatch(/abc|n=2|a%20b/);
  });

  it.each([
    ['url.query', 'accessToken=abc&n=2', 'accessToken=REDACTED&n=REDACTED'],
    ['url.query', '?accessToken=abc&n=2', '?accessToken=REDACTED&n=REDACTED'],
    ['url.query', '', ''],
  ])('redacts the query string in %s (%s)', (key, value, expected) => {
    expect(redactAttribute(key, value)).toBe(expected);
  });

  it('drops the fragment value', () => {
    expect(redactAttribute('url.full', 'https://h/x?a=1#access_token=abc')).toBe(
      'https://h/x?a=REDACTED#REDACTED',
    );
    expect(redactAttribute('url.full', 'https://h/x#section')).toBe('https://h/x#REDACTED');
    expect(redactAttribute('url.fragment', 'access_token=abc')).toBe('REDACTED');
  });

  it.each([
    ['https://user:pass@h/x?a=1', 'https://REDACTED:REDACTED@h/x?a=REDACTED'],
    ['https://tok@h/x', 'https://REDACTED@h/x'],
    ['https://a:b@c@h/x', 'https://REDACTED:REDACTED@h/x'],
  ])('keeps the userinfo redaction (%s)', (value, expected) => {
    expect(redactAttribute('url.full', value)).toBe(expected);
  });

  // The host part runs from the scheme to the first slash. When a `?` or `#` comes
  // before the `@` in it, the URL is ambiguous (a raw `?` in a password, or a query
  // that holds an address) and the whole host part becomes REDACTED.
  it.each([
    ['https://u:p#x@h/y', 'https://REDACTED/y'],
    ['postgres://app:pa?ss@db/x', 'postgres://REDACTED/x'],
    ['https://tok#x@h/y', 'https://REDACTED/y'],
    ['https://u:p?a=b#c@h/y?q=1', 'https://REDACTED/y?q=REDACTED'],
    ['https://h?e=a@b.com&x=hunter2/y', 'https://REDACTED/y'],
    ['https://user:pa?ss@host', 'https://REDACTED'],
    ['http://host:8080?email=a@b.com', 'http://REDACTED'],
    ['http://host?a=1#x@y', 'http://REDACTED'],
    ['http://host:8080#x@h', 'http://REDACTED'],
    ['//host?email=a@b.com', '//REDACTED'],
  ])('redacts the whole host part when a ? or # comes before the @ in %s', (value, expected) => {
    expect(redactAttribute('url.full', value)).toBe(expected);
  });

  // With the userinfo before any `?` or `#`, only the userinfo goes; with no `@`
  // the query rule applies.
  it.each([
    ['//u:p@h/x', '//REDACTED:REDACTED@h/x'],
    ['//tok@h/x?a=1', '//REDACTED@h/x?a=REDACTED'],
    ['https://u:p@h?x=1', 'https://REDACTED:REDACTED@h?x=REDACTED'],
    ['https://tok@h#f', 'https://REDACTED@h#REDACTED'],
    ['http://host:8080?a=1', 'http://host:8080?a=REDACTED'],
  ])('control: keeps the host when the userinfo comes first in %s', (value, expected) => {
    expect(redactAttribute('url.full', value)).toBe(expected);
  });

  it('control: does not take an @ after the first slash for userinfo in the URL rule', () => {
    expect(redactAttribute('url.path', '/a/@scope/pkg')).toBe('/a/@scope/pkg');
    expect(redactAttribute('url.full', 'https://h/a/b?a=1')).toBe('https://h/a/b?a=REDACTED');
  });

  it.each([
    'file:///app/node_modules/@nestjs/core/x.js',
    'file://host/a/@scope/pkg/x.js',
    'FILE:///srv/@a/b.js',
  ])('leaves a file URL alone: %s', (value) => {
    expect(redactAttribute('url.full', value)).toBe(value);
    expect(redactAttribute('app.stack', `at load (${value}:10:5)`)).toBe(`at load (${value}:10:5)`);
  });

  it.each([
    ['url.full', 'https://h/x;jsessionid=A1?a=1', 'https://h/x;jsessionid=REDACTED?a=REDACTED'],
    ['url.full', 'https://h/a;k=v/b;k2=v2/c', 'https://h/a;k=REDACTED/b;k2=REDACTED/c'],
    ['http.target', '/x;jsessionid=A1', '/x;jsessionid=REDACTED'],
    ['url.path', '/x;k1=A1;k2=B2', '/x;k1=REDACTED;k2=REDACTED'],
    ['url.full', 'https://h/x;flag/y', 'https://h/x;flag/y'],
  ])('redacts the matrix parameter values of %s (%s)', (key, value, expected) => {
    expect(redactAttribute(key, value)).toBe(expected);
  });

  it.each([
    ['url.full', 'https://h/verify?9f86d081884c7d659a2feaa0c55ad015', 'https://h/verify?REDACTED'],
    ['http.target', '/verify?abc123&a=1', '/verify?REDACTED&a=REDACTED'],
    ['url.query', '9f86d081884c7d65', 'REDACTED'],
    ['url.full', 'https://h/x?a=1&&b=2', 'https://h/x?a=REDACTED&&b=REDACTED'],
  ])('redacts a query part with no equals sign in %s (%s)', (key, value, expected) => {
    expect(redactAttribute(key, value)).toBe(expected);
  });

  // A base64 token ends in `=` padding, so it has an equals sign but no value.
  it.each([
    ['url.full', 'https://h/verify?dGVzdHRva2Vu==', 'https://h/verify?REDACTED'],
    ['http.target', '/verify?dGVzdHRva2VuMQ=&a=1', '/verify?REDACTED&a=REDACTED'],
    ['url.query', 'dXNlcjoxMjM=', 'REDACTED'],
    ['url.query', '?dXNlcjoxMjM=', '?REDACTED'],
    ['url.query', 'a=1&dGVzdA==;page=2', 'a=REDACTED&REDACTED;page=2'],
    ['url.query', 'page=&limit==', 'page=&REDACTED'],
    ['url.query', 'a===&b=1', 'REDACTED&b=REDACTED'],
  ])('redacts a query part whose value is only padding in %s (%s)', (key, value, expected) => {
    expect(redactAttribute(key, value)).toBe(expected);
  });

  // An empty value is no secret: `name=` stays, unless the name itself looks like a
  // base64 token (`dXNlcjoxMjM=`: eight or more characters with a digit, a capital
  // inside, or one of `+ / =`).
  it.each([
    ['url.query', 'flag=&x=1', 'flag=&x=REDACTED'],
    ['url.full', 'https://h/x?flag=&q=', 'https://h/x?flag=&q='],
    ['url.query', 'empty=', 'empty='],
    ['url.query', 'dXNlcjoxMjM=', 'REDACTED'],
    ['url.query', 'abcdEFGH=&a=1', 'REDACTED&a=REDACTED'],
    ['url.query', 'abcdefg1=', 'REDACTED'],
    ['url.query', 'abcdefgh=', 'abcdefgh='],
    ['url.query', 'q=&filter[0]=&sort_by.x-y=', 'q=&filter[0]=&REDACTED'],
    ['url.query', 'abcdefghijklmnop=', 'REDACTED'],
    ['url.query', 'abcdefghi=&a=1', 'REDACTED&a=REDACTED'],
    ['url.query', 'a%20b=', 'REDACTED'],
    ['url.query', '1a=', 'REDACTED'],
    ['url.query', 'a[b]c=', 'REDACTED'],
    ['url.query', 'abcdEFG1[0]=', 'REDACTED'],
    ['url.query', 'abcdefg1[0]=&x[1]=', 'REDACTED&x[1]='],
    ['url.query', 'filter[0]=&items[]=', 'filter[0]=&items[]='],
    ['url.query', 'k[Zq81xT9]=', 'REDACTED'],
    ['url.query', 'k[name]=&f[a_b]=&p[123456]=', 'k[name]=&f[a_b]=&p[123456]='],
    ['url.query', 'k[Name]=&k[1234567]=&k[abcdefgh]=&k[a1]=&k[a-b]=', 'REDACTED&REDACTED&REDACTED&REDACTED&REDACTED'],
  ])('keeps the name of a part with an empty value in %s (%s)', (key, value, expected) => {
    expect(redactAttribute(key, value)).toBe(expected);
  });

  it('keeps the value of a few paging and sorting names', () => {
    expect(
      redactAttribute(
        'url.full',
        'https://h/x?page=2&limit=50&offset=100&per_page=25&page_size=10&sort=-createdAt&order=asc,name',
      ),
    ).toBe('https://h/x?page=2&limit=50&offset=100&per_page=25&page_size=10&sort=-createdAt&order=asc,name');
    expect(redactAttribute('http.target', '/x?PAGE=3&q=abc')).toBe('/x?PAGE=3&q=REDACTED');
    expect(redactAttribute('url.query', 'page=2&token=abc')).toBe('page=2&token=REDACTED');
  });

  it('keeps the value of skip, take, size, pageSize, page_size and orderBy as well', () => {
    expect(
      redactAttribute('url.query', 'skip=5&take=10&size=20&pageSize=3&page_size=4&orderBy=name,-createdAt'),
    ).toBe('skip=5&take=10&size=20&pageSize=3&page_size=4&orderBy=name,-createdAt');
    expect(redactAttribute('url.query', 'skip=abc&take=1e9&size=-1&pageSize=x1&orderBy=9f86d081')).toBe(
      'skip=REDACTED&take=REDACTED&size=REDACTED&pageSize=REDACTED&orderBy=REDACTED',
    );
  });

  // http.route is the route template (`/files/:name?/x`), not a URL: its `?` marks
  // an optional parameter.
  it.each(['http.route', 'url.template'])('does not read %s as a URL', (key) => {
    expect(redactAttribute(key, '/files/:name?/x')).toBe('/files/:name?/x');
    expect(redactAttribute(key, '/users/:id')).toBe('/users/:id');
    expect(redactAttribute('app.route', '/files/:name?/x')).toBe('/files/:name?REDACTED');
  });

  // A route that holds an absolute URL (a proxy or a redirect target) gets the URL
  // rule for that URL only; the rest of the template is left alone.
  it.each(['http.route', 'url.template'])('redacts an absolute URL inside %s', (key) => {
    expect(redactAttribute(key, '/proxy/https://h/x?a=1&b=2')).toBe('/proxy/https://h/x?a=REDACTED&b=REDACTED');
    expect(redactAttribute(key, '/go/https://u:pw@h/x')).toBe('/go/https://REDACTED:REDACTED@h/x');
    expect(redactAttribute(key, '/go/https://h/x?next=/files/:name?/y')).toBe('/go/https://h/x?next=REDACTED');
    expect(redactAttribute(key, '/files/:name?/x')).toBe('/files/:name?/x');
  });

  // A route parameter is not a scheme: `:proto://:host` is a template, not a URL.
  it.each(['http.route', 'url.template'])('does not read a route parameter as a scheme in %s', (key) => {
    expect(redactAttribute(key, '/:proto://:host/x?/y')).toBe('/:proto://:host/x?/y');
    expect(redactAttribute(key, '/r/:scheme://h/x?a=1')).toBe('/r/:scheme://h/x?a=1');
  });

  // Only a `:` that starts a segment makes a parameter name; `x:https://` is a
  // label and a real URL.
  it.each(['http.route', 'url.template'])('still redacts a URL after a label in %s', (key) => {
    expect(redactAttribute(key, '/r/x:https://h/p?next=abc')).toBe('/r/x:https://h/p?next=REDACTED');
    expect(redactAttribute(key, '/go?u=a:https://h/p?next=abc')).toBe('/go?u=a:https://h/p?next=REDACTED');
    expect(redactAttribute(key, ':proto://:host/x?/y')).toBe(':proto://:host/x?/y');
  });

  it('control: still runs the credential rules on a route template', () => {
    expect(redactAttribute('http.route', '/cb?token=abc123')).toBe('/cb?token=REDACTED');
  });

  it('keeps such a value only when it is a number, or a short plain word for sort and order', () => {
    expect(redactAttribute('http.target', '/x?page=abc123def&limit=1e9999&offset=-1')).toBe(
      '/x?page=REDACTED&limit=REDACTED&offset=REDACTED',
    );
    expect(redactAttribute('http.target', '/x?sort=a%20b&order=' + 'a'.repeat(65))).toBe(
      '/x?sort=a%20b&order=REDACTED',
    );
  });

  it.each([
    ['sort=9f86d081884c7d659a2feaa0c55ad015', 'sort=REDACTED'],
    ['order=abc123', 'order=REDACTED'],
    ['sort=' + 'a'.repeat(33), 'sort=REDACTED'],
    ['sort=a|b', 'sort=REDACTED'],
    ['sort=createdAt', 'sort=createdAt'],
    ['sort=-created_at,+name', 'sort=-created_at,+name'],
    ['order=user.name:asc', 'order=user.name:asc'],
    ['sort=' + 'g'.repeat(32), 'sort=' + 'g'.repeat(32)],
    ['sort=name%20desc', 'sort=name%20desc'],
    ['sort=name%2Casc,age%2cdesc', 'sort=name%2Casc,age%2cdesc'],
    ['orderBy=created_at%20DESC', 'orderBy=created_at%20DESC'],
    ['sort=name2,-age', 'sort=name2,-age'],
    ['sort=name%41', 'sort=REDACTED'],
    ['sort=a%20b%20desc', 'sort=a%20b%20desc'],
    ['order=a%2Cb%3Ac%2Bd%20e', 'order=a%2Cb%3Ac%2Bd%20e'],
    ['sort=a%20b12%20c3', 'sort=REDACTED'],
    ['sort=ab%20cd%20ef%20gh%20ij%20kl%20mn%20op', 'sort=REDACTED'],
    ['sort=name%2', 'sort=REDACTED'],
    ['sort=name%252Casc', 'sort=REDACTED'],
    ['sort=deadbeef', 'sort=REDACTED'],
    ['sort=' + 'a'.repeat(32), 'sort=REDACTED'],
    ['sort=name123', 'sort=REDACTED'],
    ['sort=name12', 'sort=name12'],
    ['sort=name%3Aasc', 'sort=name%3Aasc'],
    ['order=score_v2_desc', 'order=score_v2_desc'],
    ['sort=a%2Bb%2bc', 'sort=a%2Bb%2bc'],
    ['sort=a1b2c3d4', 'sort=REDACTED'],
    ['sort=1name', 'sort=REDACTED'],
    ['sort=name%3', 'sort=REDACTED'],
    ['sort=1', 'sort=REDACTED'],
    ['sort=_', 'sort=REDACTED'],
    ['sort=-', 'sort=REDACTED'],
    ['sort=', 'sort='],
  ])('keeps a sort or order value only when it is a short word list with at most two digits in all (%s)', (query, expected) => {
    expect(redactAttribute('url.query', query)).toBe(expected);
  });

  it('keeps the path segments (a secret in a path is not found)', () => {
    expect(redactAttribute('url.full', 'https://h/reset/9f86d081884c7d65/confirm')).toBe(
      'https://h/reset/9f86d081884c7d65/confirm',
    );
  });

  it('leaves a URL with no query, fragment or userinfo as it is', () => {
    expect(redactAttribute('url.full', 'https://h:8080/a/b')).toBe('https://h:8080/a/b');
    expect(redactAttribute('http.target', '/a/b')).toBe('/a/b');
  });

  it('treats any attribute whose value is a URL with a query as a URL', () => {
    expect(redactAttribute('app.callback', 'https://h/cb?x=1&y=2')).toBe(
      'https://h/cb?x=REDACTED&y=REDACTED',
    );
    expect(redactAttribute('app.next', '/cb?x=1&y=2#top')).toBe('/cb?x=REDACTED&y=REDACTED#REDACTED');
  });

  it('does not take a sentence with a question mark for a URL', () => {
    expect(redactAttribute('app.note', 'is it done? yes')).toBe('is it done? yes');
    expect(redactAttribute('app.note', 'page 2? a=1')).toBe('page 2? a=1');
  });

  it('redacts each element of an array', () => {
    expect(redactAttribute('url.full', ['https://h/x?a=1', 'https://h/y'])).toEqual([
      'https://h/x?a=REDACTED',
      'https://h/y',
    ]);
  });

  it('applies to event and link attributes as well', () => {
    const span = {
      name: 'n',
      events: [{ name: 'e', attributes: { 'url.full': 'https://h/x?a=1' } }],
      links: [{ attributes: { 'http.target': '/x?b=2' } }],
    };
    redactSpan(span as never);
    expect(span.events[0].attributes['url.full']).toBe('https://h/x?a=REDACTED');
    expect(span.links[0].attributes['http.target']).toBe('/x?b=REDACTED');
  });

  it('still runs the free-text rules on the rest of the value', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
    expect(redactAttribute('url.full', `https://h/${jwt}/x?a=1`)).toBe(
      'https://h/REDACTED/x?a=REDACTED',
    );
  });
});

// Header attributes are redacted by an allowlist: a header whose name is not on
// it has its whole value replaced, whatever it is called.
describe('redactSpan header attributes', () => {
  const SAFE = [
    'content-type',
    'content-length',
    'accept',
    'accept-encoding',
    'user-agent',
    'host',
    'x-request-id',
    'traceparent',
    'tracestate',
    'content-encoding',
    'cache-control',
    'retry-after',
  ];

  const redactHeaders = (attributes: Record<string, unknown>) => {
    const span = { name: 'GET /x', attributes: { ...attributes } };
    redactSpan(span as never);
    return span.attributes;
  };

  it.each([
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'x-auth-token',
    'x-csrf-token',
    'x-amz-security-token',
    'x-forwarded-authorization',
    'x-custom-thing',
    'www-authenticate',
    'etag',
    'x-keepalive',
    'referer',
    'location',
  ])('replaces the whole value of the %s header, listed or not', (name) => {
    const out = redactHeaders({
      [`http.request.header.${name}`]: 'plain value with no secret shape',
      [`http.response.header.${name}`]: 'another plain value',
    });

    expect(out[`http.request.header.${name}`]).toBe('REDACTED');
    expect(out[`http.response.header.${name}`]).toBe('REDACTED');
  });

  it.each(SAFE)('keeps the value of the %s header', (name) => {
    const out = redactHeaders({
      [`http.request.header.${name}`]: 'plain value',
      [`http.response.header.${name}`]: 'another value',
    });

    expect(out[`http.request.header.${name}`]).toBe('plain value');
    expect(out[`http.response.header.${name}`]).toBe('another value');
  });

  it('still runs the free-text rules on the headers it keeps', () => {
    const out = redactHeaders({ 'http.request.header.user-agent': 'agent token=abc123' });
    expect(out['http.request.header.user-agent']).toBe('agent token=REDACTED');
  });

  it('replaces array values element by element', () => {
    const out = redactHeaders({
      'http.response.header.set-cookie': ['sid=abc; Path=/', 'theme=dark'],
      'http.request.header.accept': ['text/html', 'application/json'],
    });

    expect(out['http.response.header.set-cookie']).toEqual(['REDACTED', 'REDACTED']);
    expect(out['http.request.header.accept']).toEqual(['text/html', 'application/json']);
  });

  it('matches the underscore spelling and any letter case', () => {
    const out = redactHeaders({
      'http.request.header.x_api_key': 'k1',
      'http.request.header.X-Auth-Token': 'k2',
      'http.request.header.proxy_authorization': 'k3',
      'http.request.header.Content_Type': 'application/json',
      'http.request.header.USER-AGENT': 'agent',
    });

    expect(Object.values(out)).toEqual(['REDACTED', 'REDACTED', 'REDACTED', 'application/json', 'agent']);
  });

  it('covers messaging and gRPC metadata attributes the same way', () => {
    const out = redactHeaders({
      'messaging.header.authorization': 'k1',
      'messaging.header.x-request-id': 'r1',
      'rpc.grpc.request.metadata.authorization': 'k2',
      'rpc.grpc.response.metadata.content-type': 'application/grpc',
    });

    expect(out).toEqual({
      'messaging.header.authorization': 'REDACTED',
      'messaging.header.x-request-id': 'r1',
      'rpc.grpc.request.metadata.authorization': 'REDACTED',
      'rpc.grpc.response.metadata.content-type': 'application/grpc',
    });
  });

  it('scrubs header attributes on events and links too', () => {
    const span = {
      name: 'n',
      events: [{ name: 'e', attributes: { 'http.request.header.cookie': 'sid=abc' } }],
      links: [{ attributes: { 'http.request.header.authorization': 'opaque' } }],
    };

    redactSpan(span as never);

    expect(span.events[0].attributes['http.request.header.cookie']).toBe('REDACTED');
    expect(span.links[0].attributes['http.request.header.authorization']).toBe('REDACTED');
  });

  it.each([
    'rpc.request.header',
    'rpc.response.header',
    'rpc.request.metadata',
    'rpc.response.metadata',
    'rpc.grpc.request.metadata',
    'rpc.grpc.response.metadata',
    'rpc.connect_rpc.request.metadata',
    'rpc.connect_rpc.response.metadata',
  ])('treats %s.<name> as a header attribute', (prefix) => {
    const span = {
      name: 'n',
      attributes: {
        [`${prefix}.x-custom`]: ['a'],
        [`${prefix}.custom_key`]: 'b',
        [`${prefix}.content-type`]: 'application/grpc',
        [`${prefix}.User-Agent`]: 'grpc-node',
      } as Record<string, unknown>,
    };
    redactSpan(span as never);
    expect(span.attributes).toEqual({
      [`${prefix}.x-custom`]: ['REDACTED'],
      [`${prefix}.custom_key`]: 'REDACTED',
      [`${prefix}.content-type`]: 'application/grpc',
      [`${prefix}.User-Agent`]: 'grpc-node',
    });
  });

  it('does not treat other attributes that end in a header name as headers', () => {
    const span = {
      name: 'n',
      attributes: {
        'app.etag': 'user=abc',
        'http.request.etag': 'x',
        httpXrequestXheaderXetag: 'user=abc',
      },
    };

    redactSpan(span as never);

    expect(span.attributes).toEqual({
      'app.etag': 'user=abc',
      'http.request.etag': 'x',
      httpXrequestXheaderXetag: 'user=abc',
    });
  });
});

describe('redactSpan attribute keys', () => {
  const KEYS = [
    'login.password',
    'db.query.parameter.token',
    'user.accessToken',
    'app.client_secret',
    'a.b.x-auth-token',
    'aws.credential',
    'tls.private_key',
    'tls.private-key',
    'svc.apikey',
    'svc.api_key',
    'svc.api-key',
    'svc.passwd',
    'app.Authorization',
    'req.cookie',
    'token',
    'password',
  ];

  const spanWith = (key: string, value: unknown) => ({
    name: 'n',
    attributes: { [key]: value, keep: 'plain' } as Record<string, unknown>,
    events: [{ name: 'e', attributes: { [key]: value } as Record<string, unknown> }],
    links: [{ attributes: { [key]: value } as Record<string, unknown> }],
  });

  it.each(KEYS)('redacts the whole value under the key %s, on spans, events and links', (key) => {
    const span = spanWith(key, 'plain words');
    redactSpan(span as never);
    expect(span.attributes[key]).toBe('REDACTED');
    expect(span.events[0].attributes[key]).toBe('REDACTED');
    expect(span.links[0].attributes[key]).toBe('REDACTED');
    expect(span.attributes.keep).toBe('plain');
  });

  it('redacts arrays element by element and values that are not strings', () => {
    const span = spanWith('login.password', ['a', 'b']);
    span.attributes['login.token'] = 12345;
    span.attributes['login.secret'] = true;
    redactSpan(span as never);
    expect(span.attributes['login.password']).toEqual(['REDACTED', 'REDACTED']);
    expect(span.attributes['login.token']).toBe('REDACTED');
    expect(span.attributes['login.secret']).toBe('REDACTED');
  });

  it('only looks at the last segment, and at the end of it', () => {
    const attributes: Record<string, unknown> = {
      'token.type': 'bearer',
      'password.policy': 'min 8',
      'gen_ai.usage.input_tokens': 12,
      'app.tokens': 'a',
      'app.secretary': 'bob',
      'app.passwords': 'x',
      'cookie.name': 'c',
    };
    const span = { name: 'n', attributes: { ...attributes } };
    redactSpan(span as never);
    expect(span.attributes).toEqual(attributes);
  });

  it('applies to resource attributes too', () => {
    class Res {
      constructor(private readonly raw: Record<string, unknown>) {}
      get attributes() {
        return this.raw;
      }
    }
    const span = { name: 'n', resource: new Res({ 'service.name': 's', 'deploy.token': 'abc123' }) };
    redactSpan(span as never);
    expect(span.resource.attributes).toEqual({ 'service.name': 's', 'deploy.token': 'REDACTED' });
  });
});

describe('redactSpan resource attributes', () => {
  // The SDK's Resource has a getter-only `attributes` and a private raw list,
  // so the span gets a view that shadows `attributes`.
  class FakeResource {
    constructor(private readonly raw: Record<string, unknown>) {}
    get attributes() {
      return this.raw;
    }
    tag() {
      return 'inherited';
    }
  }
  const resourceOf = (span: unknown) =>
    (span as { resource: FakeResource }).resource;

  const ARGS = [
    '/usr/bin/node',
    '--token=abc123',
    '--api-key',
    'k-999',
    '--db=postgres://u:p4ss@db/x',
    '--port=3000',
    'dist/main',
    '--password',
  ];

  // The command line is redacted by position, not by flag name: the executable
  // and the script path stay, everything after them becomes one REDACTED.
  const argsOf = (args: unknown) => {
    const span = {
      name: 'n',
      resource: new FakeResource({ 'service.name': 'svc', 'process.command_args': args }),
    };
    redactSpan(span as never);
    return resourceOf(span).attributes['process.command_args'];
  };
  const lineOf = (line: string) => {
    const span = { name: 'n', resource: new FakeResource({ 'process.command_line': line }) };
    redactSpan(span as never);
    return resourceOf(span).attributes['process.command_line'];
  };

  describe('node flags in front of the script', () => {
    // The SDK builds process.command_args as [argv0, ...execArgv, ...argv.slice(1)],
    // so the script sits after the node flags of THIS process.
    const original = process.execArgv;
    const withExecArgv = (execArgv: string[], work: () => void) => {
      process.execArgv = execArgv;
      try {
        work();
      } finally {
        process.execArgv = original;
      }
    };

    it('keeps the flag names and the script', () => {
      withExecArgv(['--enable-source-maps'], () => {
        expect(argsOf(['node', '--enable-source-maps', 'dist/main'])).toEqual([
          'node',
          '--enable-source-maps',
          'dist/main',
        ]);
        expect(argsOf(['node', '--enable-source-maps', 'dist/main', '--token=abc123'])).toEqual([
          'node',
          '--enable-source-maps',
          'dist/main',
          'REDACTED',
        ]);
      });
    });

    it('drops the =value of a flag and the value argument of a flag', () => {
      withExecArgv(['--inspect=0.0.0.0:9229', '-r', 'ts-node/register'], () => {
        expect(
          argsOf(['node', '--inspect=0.0.0.0:9229', '-r', 'ts-node/register', 'dist/main']),
        ).toEqual(['node', '--inspect', '-r', 'dist/main', 'REDACTED']);
      });
    });

    it('does the same for a command line string', () => {
      withExecArgv(['--enable-source-maps'], () => {
        expect(lineOf('node --enable-source-maps dist/main --password hunter2')).toBe(
          'node --enable-source-maps dist/main REDACTED',
        );
      });
    });

    it('ignores execArgv when the command does not start with those flags', () => {
      withExecArgv(['--enable-source-maps'], () => {
        expect(argsOf(['node', 'dist/main', '--token=abc123'])).toEqual([
          'node',
          'dist/main',
          'REDACTED',
        ]);
      });
    });

    it('keeps only the flags when there is no script', () => {
      withExecArgv(['--enable-source-maps'], () => {
        expect(argsOf(['node', '--enable-source-maps'])).toEqual(['node', '--enable-source-maps']);
      });
    });
  });

  describe('every string resource attribute', () => {
    const resourceWith = (raw: Record<string, unknown>) => {
      const span = { name: 'n', resource: new FakeResource(raw) };
      redactSpan(span as never);
      return resourceOf(span).attributes;
    };

    it('runs strings and arrays of strings through the free-text rules', () => {
      expect(
        resourceWith({
          'deployment.url': 'https://h/x?a=1&page=2',
          'service.note': 'sent Bearer abc123def',
          'k8s.labels': ['ok', 'password=abc123'],
          'service.name': 'svc',
          'process.pid': 42,
          'telemetry.sdk.enabled': true,
        }),
      ).toEqual({
        'deployment.url': 'https://h/x?a=REDACTED&page=2',
        'service.note': 'sent Bearer REDACTED',
        'k8s.labels': ['ok', 'password=REDACTED'],
        'service.name': 'svc',
        'process.pid': 42,
        'telemetry.sdk.enabled': true,
      });
    });

    it('applies the command rule to process.command as well', () => {
      expect(resourceWith({ 'process.command': '/usr/bin/node dist/main --token=abc123' })).toEqual({
        'process.command': '/usr/bin/node dist/main REDACTED',
      });
      expect(resourceWith({ 'process.command': '/usr/bin/node' })).toEqual({
        'process.command': '/usr/bin/node',
      });
    });
  });

  it('keeps the executable and the script and replaces everything after them', () => {
    expect(
      argsOf(['/usr/bin/node', 'dist/main', '--token=abc123', '--password', '-abc', '--port=3000']),
    ).toEqual(['/usr/bin/node', 'dist/main', 'REDACTED']);
    expect(argsOf(['node', 'dist/main', '--db-password=x', 'DB_PASSWORD=y'])).toEqual([
      'node',
      'dist/main',
      'REDACTED',
    ]);
  });

  it('keeps the arguments in a process.command_args that has no flag after the script', () => {
    expect(argsOf(['node', 'dist/main'])).toEqual(['node', 'dist/main']);
    expect(argsOf(['node'])).toEqual(['node']);
    expect(argsOf([])).toEqual([]);
  });

  it('does not take a flag for the script', () => {
    expect(argsOf(ARGS)).toEqual(['/usr/bin/node', 'REDACTED']);
    expect(argsOf(['node', '--require', 'x.js', 'dist/main'])).toEqual(['node', 'REDACTED']);
  });

  it('replaces the arguments of process.command_args in the exported resource', () => {
    const span = {
      name: 'n',
      resource: new FakeResource({ 'service.name': 'svc', 'process.command_args': ARGS }),
    };

    redactSpan(span as never);

    expect(resourceOf(span).attributes['process.command_args']).toEqual(['/usr/bin/node', 'REDACTED']);
    expect(resourceOf(span).attributes['service.name']).toBe('svc');
    expect(JSON.stringify(resourceOf(span).attributes)).not.toMatch(/abc123|k-999|p4ss/);
  });

  it('scrubs process.command_line the same way', () => {
    expect(lineOf('node dist/main --token=abc123 --client-secret s3 --port=3000')).toBe(
      'node dist/main REDACTED',
    );
    expect(lineOf('node dist/main')).toBe('node dist/main');
    expect(lineOf('node --password -abc')).toBe('node REDACTED');
  });

  it('keeps a quoted executable path with a space in it', () => {
    expect(lineOf('"/opt/my node/bin/node" dist/main --password x')).toBe(
      '"/opt/my node/bin/node" dist/main REDACTED',
    );
  });

  it('still runs the free-text rules on the kept executable and script', () => {
    expect(argsOf(['node', 'dist/main?token=abc123'])).toEqual(['node', 'dist/main?token=REDACTED']);
  });

  it('leaves values that are not strings alone', () => {
    expect(argsOf(['node', 'dist/main', 5, null])).toEqual(['node', 'dist/main', 'REDACTED']);
    expect(argsOf(7)).toBe(7);
  });

  it('leaves the SDK resource itself untouched and keeps its other members', () => {
    const original = new FakeResource({ 'process.command_args': ARGS });
    const span = { name: 'n', resource: original };

    redactSpan(span as never);

    expect(original.attributes['process.command_args']).toEqual(ARGS);
    expect(span.resource).not.toBe(original);
    expect(span.resource.tag()).toBe('inherited');
  });

  it('gives every span of one resource the same view', () => {
    const shared = new FakeResource({ 'process.command_args': ARGS });
    const first = { name: 'a', resource: shared };
    const second = { name: 'b', resource: shared };

    redactSpan(first as never);
    redactSpan(second as never);

    expect(first.resource).toBe(second.resource);
  });

  it('keeps the original resource when nothing in it needs scrubbing', () => {
    const clean = new FakeResource({
      'service.name': 'svc',
      'process.command_args': ['node', 'dist/main'],
    });
    const span = { name: 'n', resource: clean };

    redactSpan(span as never);

    expect(span.resource).toBe(clean);
  });

  it('copes with a resource that has no command attributes or no attributes', () => {
    const none = { name: 'n', resource: new FakeResource({ 'service.name': 'svc' }) };
    expect(() => redactSpan(none as never)).not.toThrow();
    expect(() => redactSpan({ name: 'n', resource: {} } as never)).not.toThrow();
  });
});

describe('redactSpan database statements', () => {
  const redactAttribute = (key: string, value: unknown) => {
    const span = { name: 'n', attributes: { [key]: value } as Record<string, unknown> };
    redactSpan(span as never);
    return span.attributes[key];
  };
  const sql = (statement: string) => redactAttribute('db.statement', statement);

  it.each([
    ["SET reset_token = 'abc123' WHERE id = 1", 'SET reset_token = ? WHERE id = ?'],
    ["INSERT INTO t (a, b) VALUES ('it''s', 2.5e3)", 'INSERT INTO t (a, b) VALUES (?, ?)'],
    ["UPDATE u SET pw = 'x''y''z' WHERE n = 0xDEADBEEF", 'UPDATE u SET pw = ? WHERE n = ?'],
    ["SELECT * FROM u WHERE a = '' AND b = 'a' LIMIT 10 OFFSET 20", 'SELECT * FROM u WHERE a = ? AND b = ? LIMIT ? OFFSET ?'],
    ["SELECT 'a','b',1,2", 'SELECT ?,?,?,?'],
    ['SELECT -1, +2, 3.14', 'SELECT -?, +?, ?'],
  ])('replaces the literals in %s', (statement, expected) => {
    expect(sql(statement)).toBe(expected);
  });

  it('keeps placeholders, identifiers and quoted identifiers', () => {
    for (const statement of [
      'SELECT "public"."User"."id" FROM "public"."User" WHERE "id" = $1 LIMIT $2 OFFSET $3',
      'SELECT t2.col1 FROM table_2 t2 WHERE t2.a = ? AND b = :name AND c = @p1 AND d = %s',
      'SELECT `col1` FROM `t1` WHERE x = ?',
    ]) {
      expect(sql(statement)).toBe(statement);
    }
  });

  it('replaces an unterminated string through the end of the statement', () => {
    expect(sql("SELECT 1 WHERE a = 'abc")).toBe('SELECT ? WHERE a = ?');
  });

  it('replaces escape strings (E\'..\') with backslash escapes, and dollar-quoted strings', () => {
    expect(sql("SELECT E'it\\'s secret', 1")).toBe('SELECT ?, ?');
    expect(sql('SELECT $$sec ret$$, $tag$a$b$tag$, $1')).toBe('SELECT ?, ?, $1');
    expect(sql('SELECT $$never closed')).toBe('SELECT ?');
  });

  it.each([
    ['SELECT $q1$hunter2$q1$', 'SELECT ?'],
    ['SELECT $é$x$é$, 1', 'SELECT ?, ?'],
    ['SELECT $_a9$one$two$_a9$ FROM t', 'SELECT ? FROM t'],
    ['SELECT $日本$secret$日本$', 'SELECT ?'],
    ['SELECT é$x$é$ FROM t', 'SELECT é$x$é$ FROM t'],
    ['SELECT $1, $2$x$2$', 'SELECT $1, $2$x$2$'],
  ])('reads a dollar tag as a Postgres identifier in %s', (statement, expected) => {
    expect(sql(statement)).toBe(expected);
  });

  // A comment is skipped, so a quote inside it does not open a literal that would
  // swallow (or mis-pair) what follows. The comment text itself is kept.
  // `DD` is the SQL line comment marker (two hyphens), spelled out here.
  const DD = '-'.repeat(2);
  it.each([
    [`SELECT 1 ${DD} it's a note\nWHERE a = 'x'`, `SELECT ? ${DD} it's a note\nWHERE a = ?`],
    ["SELECT 1 /* don't */ , 'x'", "SELECT ? /* don't */ , ?"],
    [`SELECT 1 ${DD} open 'quote`, `SELECT ? ${DD} open 'quote`],
    ["SELECT 1 /* open ' comment", "SELECT ? /* open ' comment"],
    [`SELECT 5 /* a */ + 6 ${DD} b\n+ 7`, `SELECT ? /* a */ + ? ${DD} b\n+ ?`],
    [`SELECT '${DD}not a comment', '/*x*/', 2`, 'SELECT ?, ?, ?'],
    [`SELECT $$${DD} x$$, 1`, 'SELECT ?, ?'],
    [`SELECT "a${DD}b" FROM t ${DD} c\nWHERE x = 1`, `SELECT "a${DD}b" FROM t ${DD} c\nWHERE x = ?`],
    [`SELECT 1${DD}2`, `SELECT ?${DD}2`],
    // A line comment ends at a carriage return as well as a line feed.
    [`SELECT 1 ${DD} n\r WHERE k = 'abc123'`, `SELECT ? ${DD} n\r WHERE k = ?`],
    [`SELECT 1 ${DD} n\r\nWHERE k = 'abc123'`, `SELECT ? ${DD} n\r\nWHERE k = ?`],
  ])('skips the comments in %j', (statement, expected) => {
    expect(sql(statement)).toBe(expected);
  });

  // Unicode whitespace is not part of an identifier, so a number after it is a
  // number (a no-break space, a line separator, an ideographic space).
  it.each([
    ['id = 42', 'id = ?'],
    ['id =　42', 'id =　?'],
    ['id = 42', 'id = ?'],
    ['id =﻿42', 'id =﻿?'],
    ['SELECT $1', 'SELECT $1'],
    ['SELECT $$secret$$', 'SELECT ?'],
    ['SELECT E\'a\\\'b\'', 'SELECT ?'],
    ['SELECT é42', 'SELECT é42'],
  ])('reads Unicode whitespace as a break in %j', (statement, expected) => {
    expect(sql(statement)).toBe(expected);
  });

  it('treats a backslash as an ordinary character in a plain string', () => {
    expect(sql("SELECT 'C:\\' , 1")).toBe('SELECT ? , ?');
  });

  it('covers db.query.text as well, and arrays of statements', () => {
    expect(redactAttribute('db.query.text', "SELECT 1 WHERE t = 'x'")).toBe('SELECT ? WHERE t = ?');
    expect(redactAttribute('db.statement', ["SELECT 'a'", 'SELECT 2'])).toEqual(['SELECT ?', 'SELECT ?']);
  });

  it('leaves the literals of other attributes alone', () => {
    expect(redactAttribute('app.note', "a = 'abc' and 5")).toBe("a = 'abc' and 5");
  });

  it('still runs the free-text rules on what remains', () => {
    expect(sql('SELECT 1 /* Bearer abc123 */')).toBe('SELECT ? /* Bearer REDACTED */');
  });

  it.each([
    ['quotes', "'".repeat(16 * 1024)],
    ['unterminated strings', "x = 'a".repeat(3000)],
    ['dollar tags', '$a$'.repeat(6000)],
    ['digits and dots', '1.'.repeat(8 * 1024)],
    ['double quotes', '"'.repeat(16 * 1024)],
    ['unicode dollar tags', '$é$'.repeat(6000)],
    ['named dollar tags', '$q1$x'.repeat(6000)],
    ['line comments', `${DD} a 'b\n`.repeat(3000)],
    ['carriage return comments', `${DD} a 'b\r`.repeat(3000)],
    ['no-break spaces', ' 1'.repeat(8 * 1024)],
    ['block comment openers', '/*'.repeat(8 * 1024)],
    ['hyphens', '-'.repeat(16 * 1024)],
  ])('finishes in linear time on %s', (_name, text) => {
    expectLinear(sql, text);
  });
});

// Each limit documented in the file header and in ARCHITECTURE.md is pinned here
// by what the code does today. A test that fails here means a limit was lifted
// (update the docs) or a secret that was found is now missed.
describe('documented limits of the free-text scrubber', () => {
  const leaks = (text: string, secret: string) => expect(redactFull(text)).toContain(secret);

  it('does not look at path segments', () => {
    leaks('GET /reset/hunter2/confirm', 'hunter2');
    const span = { name: 'n', attributes: { 'url.full': 'https://h/reset/hunter2/confirm' } };
    redactSpan(span as never);
    expect(span.attributes['url.full']).toBe('https://h/reset/hunter2/confirm');
  });

  it('does not find an encoded scheme word (%42earer)', () => {
    leaks('%42earer abc123', 'abc123');
    leaks('%42earer%20abc123', 'abc123');
  });

  it('leaves what follows a literal space or an encoded space inside a credential', () => {
    leaks('Bearer%20ab%20c123', 'c123');
    leaks('Bearer%20abc 123', ' 123');
  });

  it('does not take a space around the equals sign', () => {
    leaks('password = hunter2', 'hunter2');
  });

  it('redacts only the first word of an unquoted colon value', () => {
    expect(redactFull('password: my secret words')).toBe('password: REDACTED secret words');
  });

  it('stops a quoted value at an escaped quote', () => {
    leaks(String.raw`{"password":"a\"b hunter2"}`, 'hunter2');
  });

  it('does not look inside an attribute value that is an object', () => {
    const value = { password: 'hunter2' };
    const span = { name: 'n', attributes: { 'app.payload': value } as Record<string, unknown> };
    redactSpan(span as never);
    expect(span.attributes['app.payload']).toBe(value);
    expect(JSON.stringify(span.attributes)).toContain('hunter2');
  });

  it('leaves the segments after the third of a JWE', () => {
    const out = redactFull('eyJhbGciOiJSU0EtT0FFUCJ9.encryptedkey123.iv123.cipher123.tag123');
    expect(out).toBe('REDACTED.cipher123.tag123');
  });

  it('does not take a name that does not end in a credential word', () => {
    leaks('user=a&pw=hunter2', 'hunter2');
    leaks('secret_value=hunter2', 'hunter2');
    leaks('tokens=hunter2', 'hunter2');
  });

  it('does not find a secret in a Redis key unless it starts with a digit', () => {
    const redactStatement = (statement: string) => {
      const span = { name: 'n', attributes: { 'db.statement': statement } };
      redactSpan(span as never);
      return span.attributes['db.statement'];
    };
    expect(redactStatement('GET reset:abcdef0123')).toBe('GET reset:abcdef0123');
    expect(redactStatement('GET reset:9f86d081884c')).toBe('GET reset:?');
  });

  it('does not find a secret in prose, or under a weak name', () => {
    leaks('the password is hunter2', 'hunter2');
    leaks('pin=4821 pw=hunter2', 'hunter2');
  });

  it('does not redact code= in free text, but does in a URL query', () => {
    expect(redactFull('failed code=P2002')).toBe('failed code=P2002');
    const span = { name: 'n', attributes: { 'url.full': 'https://h/cb?code=abc123' } };
    redactSpan(span as never);
    expect(span.attributes['url.full']).toBe('https://h/cb?code=REDACTED');
  });

  it('keeps the text of a SQL comment, and does not read a dollar tag over 64 characters', () => {
    const redactStatement = (statement: string) => {
      const span = { name: 'n', attributes: { 'db.statement': statement } };
      redactSpan(span as never);
      return String(span.attributes['db.statement']);
    };
    expect(redactStatement('SELECT 1 /* hunter2 */')).toContain('hunter2');
    const tag = `$${'a'.repeat(65)}$`;
    expect(redactStatement(`SELECT ${tag}hunter2${tag}`)).toContain('hunter2');
  });

  it('does not nest block comments, so a quote after an inner close can pair wrongly', () => {
    const span = {
      name: 'n',
      attributes: { 'db.statement': "SELECT 1 /* /* */ ' */ , 'abc123'" },
    };
    redactSpan(span as never);
    // Postgres reads the whole of `/* /* */ ' */` as one comment; the scan ends it
    // at the first `*/`, so the quote after it opens a literal and abc123 is left.
    expect(span.attributes['db.statement']).toContain('abc123');
  });

  it('treats a double-quoted word in a statement as an identifier', () => {
    const span = { name: 'n', attributes: { 'db.statement': 'SELECT 1 WHERE a = "hunter2"' } };
    redactSpan(span as never);
    expect(span.attributes['db.statement']).toBe('SELECT ? WHERE a = "hunter2"');
  });
});

// The list of limits is written twice, in the header of tracing.ts and in
// ARCHITECTURE.md (Tracing). The two must say the same.
describe('the list of limits in the docs', () => {
  const architecture = join(__dirname, '..', '..', '..', 'ARCHITECTURE.md');
  const bullets = (lines: string[], from: RegExp, to: RegExp, bullet: RegExp) => {
    const start = lines.findIndex((line) => from.test(line));
    const end = lines.findIndex((line, index) => index > start && to.test(line));
    return lines
      .slice(start + 1, end)
      .map((line) => bullet.exec(line)?.[1])
      .filter((item): item is string => item !== undefined);
  };
  const headerLimits = () =>
    bullets(
      readFileSync(join(__dirname, 'tracing.ts'), 'utf8').split(/\r?\n/),
      /Known limits:/,
      /Keep secrets out of URL paths/,
      /^ \*  - (.+)$/,
    );

  it('has a list in the header of tracing.ts', () => {
    expect(headerLimits().length).toBeGreaterThanOrEqual(15);
  });

  it('claims no more than it has: nothing says every limit is pinned', () => {
    const header = readFileSync(join(__dirname, 'tracing.ts'), 'utf8');
    expect(header).not.toMatch(/each (?:limit )?(?:below )?(?:is )?pinned/i);
  });

  it('is the same list as the one in ARCHITECTURE.md', () => {
    // A missing file fails: a skipped check proves nothing.
    expect(existsSync(architecture)).toBe(true);
    const docs = bullets(
      readFileSync(architecture, 'utf8').split(/\r?\n/),
      /The known limits of the free-text scrubber/,
      /Keep secrets out of those places/,
      /^- (.+)$/,
    );
    expect(docs).toEqual(headerLimits());
  });
});

// Every service carries the same tracing.ts. Only the default service name differs.
describe('the copies of tracing.ts', () => {
  const SERVICES = [
    'api-gateway',
    'auth-service',
    'notification-service',
    'queue-worker',
    'search-service',
    'task-service',
    'user-service',
  ];
  const NAME_LINE = /^const DEFAULT_SERVICE_NAME = '[a-z-]+';$/m;
  const source = (service: string) => {
    const file = join(__dirname, '..', '..', service, 'src', 'tracing.ts');
    expect(existsSync(file)).toBe(true);
    return readFileSync(file, 'utf8');
  };

  it.each(SERVICES)('%s names itself and is otherwise the same file as this one', (service) => {
    const own = readFileSync(join(__dirname, 'tracing.ts'), 'utf8');
    const copy = source(service);
    expect(copy).toMatch(NAME_LINE);
    expect(copy).toContain(`const DEFAULT_SERVICE_NAME = '${service}';`);
    expect(copy.replace(NAME_LINE, '')).toBe(own.replace(NAME_LINE, ''));
  });
});

describe('RedactingSpanExporter with the real SDK', () => {
  // A real provider, a real Resource and real spans, ended and exported through
  // the real SimpleSpanProcessor, into the SDK's in-memory exporter. Nothing here
  // is a hand-built span object.
  const SECRET = 'abc123secret';

  const dump = (span: {
    name: string;
    attributes: unknown;
    events: { name: string; attributes?: unknown }[];
    links: { attributes?: unknown }[];
    status: { message?: string };
    resource: { attributes: unknown };
  }) =>
    JSON.stringify({
      name: span.name,
      attributes: span.attributes,
      events: span.events,
      links: span.links.map((link) => link.attributes),
      status: span.status,
      resource: span.resource.attributes,
    });

  const run = async () => {
    const memory = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      resource: resourceFromAttributes({
        'service.name': 'svc',
        'process.command_args': ['node', 'dist/main', `--token=${SECRET}`],
        'deployment.url': `https://h/x?sess=${SECRET}`,
        'deploy.token': SECRET,
      }),
      spanProcessors: [new SimpleSpanProcessor(new RedactingSpanExporter(memory))],
    });
    const tracer = provider.getTracer('test');

    const linked = tracer.startSpan('linked');
    const span = tracer.startSpan(`GET /x?token=${SECRET}`, {
      attributes: {
        // `email` and `x` are in no list of credential names: only the URL rule
        // (every query value) can redact them.
        'url.full': `https://u:${SECRET}@h/x?email=a@b.c&x=${SECRET}&page=2`,
        'db.statement': `SET reset_token = '${SECRET}' WHERE id = 1`,
        'http.request.header.authorization': `Bearer ${SECRET}`,
        'http.request.header.content-type': 'application/json',
        'login.password': SECRET,
        'app.note': `sent Authorization: Negotiate ${SECRET}`,
      },
      links: [{ context: linked.spanContext(), attributes: { 'link.secret': SECRET } }],
    });
    span.addEvent('exception', { 'exception.message': `failed password=${SECRET}` });
    span.setStatus({ code: SpanStatusCode.ERROR, message: `bad /y?sig=${SECRET}` });
    linked.end();
    span.end();
    await provider.forceFlush();
    const spans = memory.getFinishedSpans();
    await provider.shutdown();
    return spans;
  };

  it('redacts every part of a real span and drops no span', async () => {
    const spans = await run();

    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(dump(span as never)).not.toContain(SECRET);
      expect(dump(span as never)).not.toContain('a@b.c');
    }

    const main = spans.find((span) => span.name.startsWith('GET'))!;
    expect(main.name).toBe('GET /x?token=REDACTED');
    expect(main.attributes).toMatchObject({
      'url.full': 'https://REDACTED:REDACTED@h/x?email=REDACTED&x=REDACTED&page=2',
      'db.statement': 'SET reset_token = ? WHERE id = ?',
      'http.request.header.authorization': 'REDACTED',
      'http.request.header.content-type': 'application/json',
      'login.password': 'REDACTED',
      'app.note': 'sent Authorization: REDACTED',
    });
    expect(main.events[0].attributes).toEqual({ 'exception.message': 'failed password=REDACTED' });
    expect(main.links[0].attributes).toEqual({ 'link.secret': 'REDACTED' });
    expect(main.status.message).toBe('bad /y?sig=REDACTED');
  });

  it('redacts the real Resource and keeps its other members', async () => {
    const [span] = await run();

    expect(span.resource.attributes).toMatchObject({
      'service.name': 'svc',
      'process.command_args': ['node', 'dist/main', 'REDACTED'],
      'deployment.url': 'https://h/x?sess=REDACTED',
      'deploy.token': 'REDACTED',
    });
    expect(JSON.stringify(span.resource.getRawAttributes())).not.toContain(SECRET);
  });
});

describe('RedactingSpanExporter failure handling', () => {
  const makeInner = () => ({
    export: jest.fn((_spans: unknown, done: (r: { code: number }) => void) => done({ code: 0 })),
    shutdown: jest.fn().mockResolvedValue(undefined),
    forceFlush: jest.fn().mockResolvedValue(undefined),
  });

  // Redacting this span throws halfway: one attribute getter throws.
  const throwingSpan = (name: string) => {
    const attributes: Record<string, unknown> = { 'url.full': '/x?token=s3cret' };
    Object.defineProperty(attributes, 'bad', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('boom');
      },
    });
    return {
      name,
      attributes,
      events: [{ name: 'e?token=s3cret', attributes: { 'exception.message': 'x?token=s3cret' } }],
      status: { code: 2, message: 'bad ?token=s3cret' },
    };
  };

  // Neither redacting nor blanking this span can work: listing its keys throws.
  const unfixableSpan = () => ({
    name: 'n?token=s3cret',
    attributes: new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('boom');
        },
      },
    ),
  });

  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => errorSpy.mockRestore());

  it('blanks a span whose redaction throws and still exports the rest of the batch', () => {
    const inner = makeInner();
    const exporter = new RedactingSpanExporter(inner as never);
    const good = { name: 'GET /y?token=s3cret', attributes: { 'url.full': '/y?token=s3cret' } };
    const bad = throwingSpan('GET /x?token=s3cret');
    const done = jest.fn();

    exporter.export([good, bad, { name: 'plain' }] as never, done);

    expect(inner.export).toHaveBeenCalledTimes(1);
    const sent = inner.export.mock.calls[0][0] as unknown as Array<Record<string, any>>;
    expect(sent).toHaveLength(3);
    expect(sent[0].name).toBe('GET /y?token=REDACTED');
    expect(sent[1].name).toBe('redaction-failed');
    expect(sent[1].attributes['url.full']).toBe('redaction-failed');
    expect(sent[1].events[0].name).toBe('redaction-failed');
    expect(sent[1].events[0].attributes['exception.message']).toBe('redaction-failed');
    expect(sent[1].status.message).toBe('redaction-failed');
    expect(sent[2].name).toBe('plain');
    expect(JSON.stringify(sent)).not.toContain('s3cret');
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith({ code: 0 });
  });

  it('drops a span that cannot be blanked and exports the others', () => {
    const inner = makeInner();
    const exporter = new RedactingSpanExporter(inner as never);
    const done = jest.fn();

    exporter.export([unfixableSpan(), { name: 'GET /y?token=s3cret' }] as never, done);

    const sent = inner.export.mock.calls[0][0] as unknown as Array<Record<string, any>>;
    expect(sent).toHaveLength(1);
    expect(sent[0].name).toBe('GET /y?token=REDACTED');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('still calls the result callback when every span was dropped', () => {
    const inner = makeInner();
    const exporter = new RedactingSpanExporter(inner as never);
    const done = jest.fn();

    exporter.export([unfixableSpan()] as never, done);

    expect(inner.export).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith({ code: 0 });
  });

  it('reports a failure, once, when the wrapped exporter throws', () => {
    const inner = makeInner();
    inner.export.mockImplementation(() => {
      throw new Error('network down');
    });
    const exporter = new RedactingSpanExporter(inner as never);
    const done = jest.fn();

    expect(() => exporter.export([{ name: 'n' }] as never, done)).not.toThrow();

    expect(done).toHaveBeenCalledTimes(1);
    expect(done.mock.calls[0][0].code).toBe(1);
  });

  it('does not call the result callback twice when the exporter calls it, then throws', () => {
    const inner = makeInner();
    inner.export.mockImplementation((_spans: unknown, cb: (r: { code: number }) => void) => {
      cb({ code: 0 });
      throw new Error('late');
    });
    const exporter = new RedactingSpanExporter(inner as never);
    const done = jest.fn();

    exporter.export([{ name: 'n' }] as never, done);

    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith({ code: 0 });
  });

  it('passes an empty batch straight through', () => {
    const inner = makeInner();
    const exporter = new RedactingSpanExporter(inner as never);
    const done = jest.fn();

    exporter.export([] as never, done);

    expect(inner.export).toHaveBeenCalledWith([], expect.any(Function));
    expect(done).toHaveBeenCalledWith({ code: 0 });
  });
});

describe('RedactingSpanExporter', () => {
  it('scrubs spans before the wrapped exporter sees them', () => {
    const exported: unknown[] = [];
    const inner = {
      export: jest.fn((spans: unknown[], done: (r: { code: number }) => void) => {
        exported.push(JSON.stringify(spans));
        done({ code: 0 });
      }),
      shutdown: jest.fn().mockResolvedValue(undefined),
      forceFlush: jest.fn().mockResolvedValue(undefined),
    };
    const exporter = new RedactingSpanExporter(inner as never);
    const done = jest.fn();

    exporter.export(
      [{ name: 'n', attributes: { 'url.full': '/x?token=s3cret&keep=1' } }] as never,
      done,
    );

    expect(String(exported[0])).toContain('token=REDACTED&keep=REDACTED');
    expect(String(exported[0])).not.toContain('s3cret');
    expect(done).toHaveBeenCalledWith({ code: 0 });
  });

  it('passes shutdown and forceFlush through', async () => {
    const inner = {
      export: jest.fn(),
      shutdown: jest.fn().mockResolvedValue(undefined),
      forceFlush: jest.fn().mockResolvedValue(undefined),
    };
    const exporter = new RedactingSpanExporter(inner as never);

    await exporter.shutdown();
    await exporter.forceFlush();

    expect(inner.shutdown).toHaveBeenCalledTimes(1);
    expect(inner.forceFlush).toHaveBeenCalledTimes(1);
  });
});

describe('registerShutdown', () => {
  const makeProc = () =>
    Object.assign(new EventEmitter(), { exit: jest.fn() }) as EventEmitter & {
      exit: jest.Mock;
    };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    errorSpy.mockRestore();
  });

  it.each([
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ])('closes the app, flushes spans and exits 128+n on %s', async (signal, code) => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, []);

    proc.emit(signal);
    await settle();

    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(code);
  });

  it('closes the app before it flushes spans, and flushes before it exits', async () => {
    const proc = makeProc();
    const order: string[] = [];
    const sdk = {
      shutdown: jest.fn(async () => {
        order.push('flush');
      }),
    };
    proc.exit.mockImplementation(() => order.push('exit'));
    const hooks = [
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('close');
      },
    ];
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, hooks);

    proc.emit('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(order).toEqual(['close', 'flush', 'exit']);
  });

  it('still flushes and exits 1 when closing the app fails', async () => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, [() => Promise.reject(new Error('close'))]);

    proc.emit('SIGTERM');
    await settle();

    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it('runs the hooks and exits when tracing is off (no sdk)', async () => {
    const proc = makeProc();
    const hook = jest.fn().mockResolvedValue(undefined);
    registerShutdown(undefined, proc, SHUTDOWN_TIMEOUT_MS, [hook]);

    proc.emit('SIGINT');
    await settle();

    expect(hook).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(130);
  });

  it('shuts down once when both signals arrive', async () => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    const hook = jest.fn().mockResolvedValue(undefined);
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, [hook]);

    proc.emit('SIGINT');
    proc.emit('SIGTERM');
    await settle();

    expect(hook).toHaveBeenCalledTimes(1);
    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledTimes(1);
  });

  it.each(['SIGTERM', 'SIGINT'])(
    'ignores a repeated %s while shutdown runs, and keeps its listener installed',
    async (signal) => {
      const proc = makeProc();
      let finishClose: () => void = () => undefined;
      const hook = jest.fn(() => new Promise<void>((resolve) => (finishClose = resolve)));
      const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
      registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, [hook]);

      proc.emit(signal);
      await settle();
      // A removed listener is what lets Node's default action kill the process.
      expect(proc.listenerCount(signal)).toBe(1);

      proc.emit(signal);
      proc.emit(signal);
      await settle();
      expect(proc.exit).not.toHaveBeenCalled();

      finishClose();
      await settle();

      expect(hook).toHaveBeenCalledTimes(1);
      expect(sdk.shutdown).toHaveBeenCalledTimes(1);
      expect(proc.exit).toHaveBeenCalledTimes(1);
      expect(proc.exit).toHaveBeenCalledWith(signal === 'SIGTERM' ? 143 : 130);
    },
  );

  it('flushes and exits on a signal that arrives before any hook is registered', async () => {
    // main.ts registers the app close only after NestFactory.create() returns.
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    const hooks: Array<() => Promise<void>> = [];
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, hooks);

    proc.emit('SIGTERM');
    hooks.push(jest.fn().mockResolvedValue(undefined));
    await settle();

    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(hooks[0]).not.toHaveBeenCalled();
    expect(proc.exit).toHaveBeenCalledWith(143);
  });

  it('closes an app whose onModuleInit is still pending and exits with the signal code', async () => {
    // main.ts registers the app close right after NestFactory.create(), so a
    // signal during app.listen() (onModuleInit, for example Prisma connecting)
    // is covered. Nest does not wait for the pending init: onModuleDestroy runs
    // and close() resolves, so the exit code is 143, not 1.
    const events: string[] = [];
    let finishInit: () => void = () => undefined;

    @Injectable()
    class SlowInit implements OnModuleInit, OnModuleDestroy {
      onModuleInit() {
        return new Promise<void>((resolve) => {
          finishInit = resolve;
        });
      }
      onModuleDestroy() {
        events.push('destroy');
      }
    }

    const moduleRef = await Test.createTestingModule({ providers: [SlowInit] }).compile();
    const app = moduleRef.createNestApplication();
    const init = app.init();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, [() => app.close()]);
    proc.emit('SIGTERM');
    // Wait for the exit itself, not a fixed delay: a loaded machine (several
    // jest workers) makes the close slower, and that must not fail the test.
    const deadline = Date.now() + 20_000;
    while (!(proc.exit as jest.Mock).mock.calls.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(events).toEqual(['destroy']);
    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(143);

    finishInit();
    await init;
  }, 30_000);

  it('still exits when the exporter hangs', async () => {
    jest.useFakeTimers();
    const proc = makeProc();
    const sdk = { shutdown: jest.fn(() => new Promise<void>(() => undefined)) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, []);

    proc.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(SHUTDOWN_TIMEOUT_MS - 1);
    expect(proc.exit).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(proc.exit).toHaveBeenCalledWith(143);
    expect(errorSpy).toHaveBeenCalled();
  });

  it('gives up on an app that never closes, then flushes and exits 1', async () => {
    jest.useFakeTimers();
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockResolvedValue(undefined) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, [() => new Promise(() => undefined)]);

    proc.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(APP_CLOSE_TIMEOUT_MS - 1);
    expect(sdk.shutdown).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(sdk.shutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it('still exits when shutdown rejects', async () => {
    const proc = makeProc();
    const sdk = { shutdown: jest.fn().mockRejectedValue(new Error('boom')) };
    registerShutdown(sdk, proc, SHUTDOWN_TIMEOUT_MS, []);

    proc.emit('SIGTERM');
    await settle();

    expect(proc.exit).toHaveBeenCalledWith(143);
  });
});
