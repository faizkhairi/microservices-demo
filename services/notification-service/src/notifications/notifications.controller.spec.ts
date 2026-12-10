import * as http from 'http';
import { AddressInfo } from 'net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { JwtStrategy } from '../auth/jwt.strategy';
import { ServiceJwtStrategy } from '../auth/service-jwt.strategy';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

/**
 * Drives the real controller and the real JWT strategy over HTTP, so a guard
 * that is missing or not wired to a strategy shows up as a wrong status.
 * (supertest is not a dependency of this package, so node:http is used.)
 */
describe('NotificationsController authentication', () => {
  const secret = 'test-secret-value-for-jest'.padEnd(40, 'x'); // the services require 32 characters or more
  const serviceSecret = 'test-service-secret-qz'.padEnd(48, 'y'); // SERVICE_JWT_SECRET: a different secret
  let app: INestApplication;
  let port: number;
  let jwt: JwtService;
  /** A user token as auth-service issues it: JWT_SECRET, `iss: auth-service`. */
  const sign = (claims: object, opts: object = {}) =>
    jwt.sign(claims, { issuer: 'auth-service', ...opts });
  /** A service token as queue-worker issues it: SERVICE_JWT_SECRET, `iss: queue-worker`. */
  const signService = (claims: object, opts: object = {}) =>
    new JwtService({ secret: serviceSecret }).sign(claims, { issuer: 'queue-worker', ...opts });
  let create: jest.Mock;
  let findAll: jest.Mock;
  let savedSecret: string | undefined;
  let savedServiceSecret: string | undefined;

  const body = {
    userId: 'u1',
    type: 'INFO',
    channel: 'IN_APP',
    message: 'hello',
  };

  beforeAll(async () => {
    savedSecret = process.env.JWT_SECRET;
    savedServiceSecret = process.env.SERVICE_JWT_SECRET;
    process.env.JWT_SECRET = secret;
    process.env.SERVICE_JWT_SECRET = serviceSecret;
    create = jest.fn().mockResolvedValue({ id: 'n1' });
    findAll = jest.fn().mockResolvedValue([]);

    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule, JwtModule.register({ secret })],
      controllers: [NotificationsController],
      providers: [
        JwtStrategy,
        ServiceJwtStrategy,
        { provide: NotificationsService, useValue: { create, findAll } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
    jwt = moduleRef.get(JwtService);
  });

  afterAll(async () => {
    await app.close();
    if (savedSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = savedSecret;
    if (savedServiceSecret === undefined) delete process.env.SERVICE_JWT_SECRET;
    else process.env.SERVICE_JWT_SECRET = savedServiceSecret;
  });

  beforeEach(() => {
    create.mockClear();
    findAll.mockClear();
  });

  function post(
    path: string,
    payload: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(payload);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(data),
            ...headers,
          },
        },
        (res) => {
          let out = '';
          res.on('data', (chunk) => (out += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: out }));
        },
      );
      req.on('error', reject);
      req.end(data);
    });
  }

  function getStatus(path: string, token: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path, method: 'GET', headers: { authorization: `Bearer ${token}` } },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  /** Claims of a valid service token: what the queue worker signs. */
  const serviceClaims = { sub: 'queue-worker', typ: 'service', aud: 'notification-service' };

  it('rejects POST /notifications/send without a token', async () => {
    const res = await post('/notifications/send', body);

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects POST /notifications/send with a token signed by another secret', async () => {
    const forged = new JwtService({ secret: 'someone-else' }).sign({ sub: 'u1', email: 'a@b.c' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${forged}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects POST /notifications/send with an expired token', async () => {
    const expired = sign({ sub: 'u1', email: 'a@b.c' }, { expiresIn: '-10s' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${expired}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a service token signed with HS512 even when the secret is right', async () => {
    const token = signService(serviceClaims, { algorithm: 'HS512' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a user token, so a user cannot notify another user', async () => {
    // The shape auth-service issues: sub and email, no typ claim.
    const userToken = sign({ sub: 'u2', email: 'u2@b.c' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${userToken}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a token that claims another typ', async () => {
    const token = signService({ ...serviceClaims, typ: 'user' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('creates the notification when the token is a service token', async () => {
    const token = signService(serviceClaims);

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ id: 'n1' });
    expect(create).toHaveBeenCalledWith(body);
  });

  it('accepts an eventId on /send and passes it to the service', async () => {
    const token = signService(serviceClaims);
    const withEvent = { ...body, eventId: 'queue:0b7e6f0c-3c0e-4e4e-9a53-0b6d6f0f2a10' };

    const res = await post('/notifications/send', withEvent, { authorization: 'Bearer ' + token });

    expect(res.status).toBe(201);
    expect(create).toHaveBeenCalledWith(withEvent);
  });

  it('accepts an eventId of exactly 200 characters', async () => {
    const token = signService(serviceClaims);
    const eventId = 'queue:' + 'e'.repeat(194);
    expect(eventId).toHaveLength(200);

    const res = await post(
      '/notifications/send',
      { ...body, eventId },
      { authorization: 'Bearer ' + token },
    );

    expect(res.status).toBe(201);
    expect(create).toHaveBeenCalledWith({ ...body, eventId });
  });

  it.each([
    ['a non-string eventId', 123],
    ['an eventId of 201 characters', 'queue:' + 'e'.repeat(195)],
    ['an empty eventId', ''],
    ['an eventId without the queue: prefix', 'evt-1'],
    ['a Kafka-style event id', '0b7e6f0c-3c0e-4e4e-9a53-0b6d6f0f2a10'],
    ['an eventId with only the prefix', 'queue:'],
    ['an eventId with whitespace after the prefix', 'queue:a b'],
  ])('rejects %s on /send with 400', async (_label, eventId) => {
    const token = signService(serviceClaims);

    const res = await post(
      '/notifications/send',
      { ...body, eventId },
      { authorization: 'Bearer ' + token },
    );

    expect(res.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty userId', { userId: '' }],
    ['a userId over 100 characters', { userId: 'u'.repeat(101) }],
    ['a subject over 200 characters', { subject: 's'.repeat(201) }],
    ['a message over 2000 characters', { message: 'm'.repeat(2001) }],
  ])('rejects %s on /send with 400', async (_label, override) => {
    const token = signService(serviceClaims);

    const res = await post(
      '/notifications/send',
      { ...body, ...override },
      { authorization: 'Bearer ' + token },
    );

    expect(res.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it('accepts a userId of 100, a subject of 200 and a message of 2000 characters', async () => {
    const token = signService(serviceClaims);
    const full = {
      ...body,
      userId: 'u'.repeat(100),
      subject: 's'.repeat(200),
      message: 'm'.repeat(2000),
    };

    const res = await post('/notifications/send', full, { authorization: 'Bearer ' + token });

    expect(res.status).toBe(201);
  });

  it('still rejects an unknown field on /send', async () => {
    const token = signService(serviceClaims);

    const res = await post(
      '/notifications/send',
      { ...body, sourceEventId: 'x' },
      { authorization: 'Bearer ' + token },
    );

    expect(res.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a service token without the notification-service audience', async () => {
    const token = signService({ sub: 'queue-worker', typ: 'service' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a service token minted for another audience', async () => {
    const token = signService({ ...serviceClaims, aud: 'search-service' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a refresh token on /send', async () => {
    const token = sign({ sub: 'u2', email: 'u2@b.c', typ: 'refresh' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('serves a user access token on a user route', async () => {
    const token = sign({ sub: 'u2', email: 'u2@b.c' });

    expect(await getStatus('/notifications', token)).toBe(200);
    expect(findAll).toHaveBeenCalledTimes(1);
  });

  it('rejects a service token on a user route', async () => {
    const token = signService(serviceClaims);

    expect(await getStatus('/notifications', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a refresh token used as a bearer access token on a user route', async () => {
    const token = sign({ sub: 'u2', email: 'u2@b.c', typ: 'refresh' });

    expect(await getStatus('/notifications', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a service token signed with JWT_SECRET, the user secret', async () => {
    const token = new JwtService({ secret }).sign(serviceClaims, { issuer: 'queue-worker' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['another issuer', { issuer: 'auth-service' }],
    ['no issuer', {}],
  ])('rejects a service token with %s', async (_label, opts) => {
    const token = new JwtService({ secret: serviceSecret }).sign(serviceClaims, opts);

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a user token signed with SERVICE_JWT_SECRET on a user route', async () => {
    const token = new JwtService({ secret: serviceSecret }).sign(
      { sub: 'u2', email: 'u2@b.c' },
      { issuer: 'auth-service' },
    );

    expect(await getStatus('/notifications', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a user token signed with SERVICE_JWT_SECRET on /send', async () => {
    const token = new JwtService({ secret: serviceSecret }).sign(
      { sub: 'u2', email: 'u2@b.c' },
      { issuer: 'auth-service' },
    );

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['another issuer', { issuer: 'queue-worker' }],
    ['no issuer', {}],
  ])('rejects a user token with %s on a user route', async (_label, opts) => {
    const token = jwt.sign({ sub: 'u2', email: 'u2@b.c' }, opts);

    expect(await getStatus('/notifications', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });
});
