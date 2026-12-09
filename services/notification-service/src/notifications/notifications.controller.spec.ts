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
  const secret = 'test-secret-'.padEnd(40, 'x'); // the services require 32 characters or more
  let app: INestApplication;
  let port: number;
  let jwt: JwtService;
  let create: jest.Mock;
  let findAll: jest.Mock;
  let savedSecret: string | undefined;

  const body = {
    userId: 'u1',
    type: 'INFO',
    channel: 'IN_APP',
    message: 'hello',
  };

  beforeAll(async () => {
    savedSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = secret;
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
    const expired = jwt.sign({ sub: 'u1', email: 'a@b.c' }, { expiresIn: '-10s' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${expired}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a service token signed with HS512 even when the secret is right', async () => {
    const token = jwt.sign(serviceClaims, { algorithm: 'HS512' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a user token, so a user cannot notify another user', async () => {
    // The shape auth-service issues: sub and email, no typ claim.
    const userToken = jwt.sign({ sub: 'u2', email: 'u2@b.c' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${userToken}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a token that claims another typ', async () => {
    const token = jwt.sign({ ...serviceClaims, typ: 'user' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('creates the notification when the token is a service token', async () => {
    const token = jwt.sign(serviceClaims);

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ id: 'n1' });
    expect(create).toHaveBeenCalledWith(body);
  });

  it('rejects a service token without the notification-service audience', async () => {
    const token = jwt.sign({ sub: 'queue-worker', typ: 'service' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a service token minted for another audience', async () => {
    const token = jwt.sign({ ...serviceClaims, aud: 'search-service' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a refresh token on /send', async () => {
    const token = jwt.sign({ sub: 'u2', email: 'u2@b.c', typ: 'refresh' });

    const res = await post('/notifications/send', body, { authorization: `Bearer ${token}` });

    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it('serves a user access token on a user route', async () => {
    const token = jwt.sign({ sub: 'u2', email: 'u2@b.c' });

    expect(await getStatus('/notifications', token)).toBe(200);
    expect(findAll).toHaveBeenCalledTimes(1);
  });

  it('rejects a service token on a user route', async () => {
    const token = jwt.sign(serviceClaims);

    expect(await getStatus('/notifications', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a refresh token used as a bearer access token on a user route', async () => {
    const token = jwt.sign({ sub: 'u2', email: 'u2@b.c', typ: 'refresh' });

    expect(await getStatus('/notifications', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });
});
