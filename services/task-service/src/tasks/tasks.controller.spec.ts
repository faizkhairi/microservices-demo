import { AuthGuard } from '@nestjs/passport';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { TasksModule } from './tasks.module';
import { TasksHealthController } from './tasks-health.controller';
import * as http from 'http';
import { AddressInfo } from 'net';
import { INestApplication } from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { getJwtSecret } from '../auth/jwt-secret';
import { JwtStrategy } from '../auth/jwt.strategy';
import { TasksController } from './tasks.controller';
import { TasksService } from './tasks.service';

/**
 * Drives the real controller and the real JWT strategy over HTTP.
 * (supertest is not a dependency of this package, so node:http is used.)
 */
describe('TasksController authentication', () => {
  let app: INestApplication;
  let port: number;
  let jwt: JwtService;
  /** Signs like auth-service does: `iss` is auth-service unless a test overrides it. */
  const sign = (claims: object, opts: object = {}) =>
    jwt.sign(claims, { issuer: 'auth-service', ...opts });
  let findAll: jest.Mock;

  beforeAll(async () => {
    findAll = jest.fn().mockResolvedValue({ data: [] });
    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule, JwtModule.register({ secret: getJwtSecret() })],
      controllers: [TasksController],
      providers: [JwtStrategy, { provide: TasksService, useValue: { findAll } }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
    jwt = moduleRef.get(JwtService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => findAll.mockClear());

  function get(path: string, token?: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path,
          method: 'GET',
          headers: token ? { authorization: `Bearer ${token}` } : {},
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  it('accepts a user access token (sub and email, no typ)', async () => {
    const token = sign({ sub: 'u1', email: 'u1@example.com' });

    expect(await get('/tasks', token)).toBe(200);
    expect(findAll).toHaveBeenCalledTimes(1);
  });

  it('rejects a token with no sub instead of listing every user tasks', async () => {
    const token = sign({ email: 'u1@example.com' });

    expect(await get('/tasks', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a request without a token', async () => {
    expect(await get('/tasks')).toBe(401);
  });

  it('rejects a token signed with HS512 even when the secret is right', async () => {
    const token = sign({ sub: 'u1', email: 'u1@example.com' }, { algorithm: 'HS512' });

    expect(await get('/tasks', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a refresh token used as a bearer access token', async () => {
    const token = sign({ sub: 'u1', email: 'u1@example.com', typ: 'refresh' });

    expect(await get('/tasks', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a service token on a user route', async () => {
    const token = sign({ sub: 'queue-worker', typ: 'service', aud: 'notification-service' });

    expect(await get('/tasks', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a user token signed with SERVICE_JWT_SECRET', async () => {
    const token = new JwtService({ secret: process.env.SERVICE_JWT_SECRET }).sign(
      { sub: 'u1', email: 'u1@example.com' },
      { issuer: 'auth-service' },
    );

    expect(await get('/tasks', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a user token from another issuer', async () => {
    const token = sign({ sub: 'u1', email: 'u1@example.com' }, { issuer: 'queue-worker' });

    expect(await get('/tasks', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });

  it('rejects a user token with no issuer', async () => {
    const token = jwt.sign({ sub: 'u1', email: 'u1@example.com' });

    expect(await get('/tasks', token)).toBe(401);
    expect(findAll).not.toHaveBeenCalled();
  });
});

/**
 * `GET /tasks/health` is a liveness route and must answer without a token, while
 * every task route stays behind the JWT guard. The health route is in its own controller,
 * registered before TasksController, otherwise `GET /tasks/:id` would capture "health".
 */
describe('TasksController health route', () => {
  let app: INestApplication;
  let base: string;
  let tasksService: Record<'create' | 'findAll' | 'findOne' | 'update' | 'remove', jest.Mock>;

  beforeAll(async () => {
    tasksService = {
      create: jest.fn().mockResolvedValue({ id: '1' }),
      findAll: jest.fn().mockResolvedValue({ data: [] }),
      findOne: jest.fn().mockResolvedValue({ id: '1' }),
      update: jest.fn().mockResolvedValue({ id: '1' }),
      remove: jest.fn().mockResolvedValue({ id: '1' }),
    };
    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule, JwtModule.register({ secret: getJwtSecret() })],
      // The module's own list and order, so the test fails if the health
      // controller stops being registered ahead of TasksController.
      controllers: Reflect.getMetadata('controllers', TasksModule),
      providers: [JwtStrategy, { provide: TasksService, useValue: tasksService }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers GET /tasks/health with 200 and no token', async () => {
    const res = await fetch(`${base}/tasks/health`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      expect.objectContaining({ service: 'task-service', status: 'healthy' }),
    );
    expect(tasksService.findOne).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/tasks'],
    ['GET', '/tasks'],
    ['GET', '/tasks/1'],
    ['PATCH', '/tasks/1'],
    ['DELETE', '/tasks/1'],
  ])('still answers %s %s with 401 and no token', async (method, path) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'POST' || method === 'PATCH' ? '{}' : undefined,
    });

    expect(res.status).toBe(401);
    for (const fn of Object.values(tasksService)) expect(fn).not.toHaveBeenCalled();
  });

  it('keeps the JWT guard on the whole TasksController, so new routes are guarded by default', () => {
    // @nestjs/passport memoizes AuthGuard per strategy, so this is the same class.
    expect(Reflect.getMetadata(GUARDS_METADATA, TasksController)).toEqual([AuthGuard('jwt')]);
    expect(Reflect.getMetadata(GUARDS_METADATA, TasksHealthController)).toBeUndefined();
  });
});
