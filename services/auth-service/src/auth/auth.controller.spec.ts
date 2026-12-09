import * as http from 'http';
import { AddressInfo } from 'net';
import { Global, INestApplication, Module, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { AuthModule } from './auth.module';
import { getJwtSecret } from './jwt-secret';

/**
 * Drives the real AuthModule (controller, service, JwtModule and passport
 * strategy as registered in production) over HTTP, with only the database
 * replaced by an in-memory fake. (supertest is not a dependency of this
 * package, so node:http is used.)
 */
interface UserRow {
  id: string;
  email: string;
  password: string;
}
interface RefreshRow {
  id: string;
  token: string;
  userId: string;
  expiresAt: Date;
}

function createFakePrisma() {
  const users: UserRow[] = [];
  const refreshTokens: RefreshRow[] = [];
  let seq = 0;
  return {
    users,
    refreshTokens,
    user: {
      findUnique: async ({ where }: { where: { id?: string; email?: string } }) =>
        users.find((u) => (where.id ? u.id === where.id : u.email === where.email)) ?? null,
      create: async ({ data }: { data: { email: string; password: string } }) => {
        const row = { id: `user-${++seq}`, ...data };
        users.push(row);
        return { ...row, createdAt: new Date() };
      },
    },
    refreshToken: {
      findUnique: async ({ where }: { where: { token: string } }) => {
        const row = refreshTokens.find((r) => r.token === where.token);
        if (!row) return null;
        return { ...row, user: users.find((u) => u.id === row.userId) };
      },
      create: async ({ data }: { data: Omit<RefreshRow, 'id'> }) => {
        // Like the real column, token is unique.
        if (refreshTokens.some((r) => r.token === data.token)) {
          throw new Error('Unique constraint failed on the fields: (`token`)');
        }
        const row = { id: `rt-${++seq}`, ...data };
        refreshTokens.push(row);
        return row;
      },
      delete: async ({ where }: { where: { id: string } }) => {
        const i = refreshTokens.findIndex((r) => r.id === where.id);
        if (i >= 0) refreshTokens.splice(i, 1);
      },
    },
  };
}

describe('Auth endpoints over HTTP', () => {
  let app: INestApplication;
  let port: number;
  let prisma: ReturnType<typeof createFakePrisma>;

  beforeAll(async () => {
    prisma = createFakePrisma();

    @Global()
    @Module({
      providers: [{ provide: PrismaService, useValue: prisma }],
      exports: [PrismaService],
    })
    class FakePrismaModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [FakePrismaModule, AuthModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
  });

  function call(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown } = {},
  ): Promise<{ status: number; json: any }> {
    return new Promise((resolve, reject) => {
      const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
      const headers: Record<string, string | number> = {};
      if (opts.token) headers.authorization = `Bearer ${opts.token}`;
      if (data !== undefined) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = Buffer.byteLength(data);
      }
      const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        let out = '';
        res.on('data', (chunk) => (out += chunk));
        res.on('end', () => {
          let json: any;
          try {
            json = JSON.parse(out);
          } catch {
            json = out;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      });
      req.on('error', reject);
      req.end(data);
    });
  }

  async function registerAndLogin(email: string) {
    const credentials = { email, password: 'correct-horse-battery' };
    expect((await call('POST', '/auth/register', { body: credentials })).status).toBe(201);
    const login = await call('POST', '/auth/login', { body: credentials });
    expect(login.status).toBe(200);
    return login.json as { accessToken: string; refreshToken: string; user: { id: string } };
  }

  it('lets a freshly issued access token reach a protected route', async () => {
    const { accessToken } = await registerAndLogin('flow@example.com');

    const me = await call('GET', '/auth/me', { token: accessToken });

    expect(me.status).toBe(200);
    expect(me.json.email).toBe('flow@example.com');
  });

  it('rejects a token signed with HS512 even when the secret is right', async () => {
    const { user } = await registerAndLogin('hs512@example.com');
    const forged = new JwtService({ secret: getJwtSecret() }).sign(
      { sub: user.id, email: 'hs512@example.com' },
      { algorithm: 'HS512', expiresIn: '5m' },
    );

    const me = await call('GET', '/auth/me', { token: forged });

    expect(me.status).toBe(401);
  });

  it('rejects a refresh token used as a bearer access token', async () => {
    const { refreshToken } = await registerAndLogin('bearer-refresh@example.com');

    const me = await call('GET', '/auth/me', { token: refreshToken });

    expect(me.status).toBe(401);
  });

  it('rejects a service token on a user route', async () => {
    const { user } = await registerAndLogin('service-on-user@example.com');
    const serviceToken = new JwtService({ secret: getJwtSecret() }).sign(
      { sub: user.id, typ: 'service', aud: 'notification-service' },
      { expiresIn: '1m' },
    );

    const me = await call('GET', '/auth/me', { token: serviceToken });

    expect(me.status).toBe(401);
  });

  it('rejects an access token sent to /auth/refresh', async () => {
    const { accessToken } = await registerAndLogin('access-on-refresh@example.com');

    const res = await call('POST', '/auth/refresh', { body: { refreshToken: accessToken } });

    expect(res.status).toBe(401);
  });

  it('still refreshes end to end: a new pair is issued and the new access token works', async () => {
    const { refreshToken } = await registerAndLogin('refresh-flow@example.com');

    const refreshed = await call('POST', '/auth/refresh', { body: { refreshToken } });

    expect(refreshed.status).toBe(200);
    expect(refreshed.json.message).toBe('Token refreshed successfully');
    const me = await call('GET', '/auth/me', { token: refreshed.json.accessToken });
    expect(me.status).toBe(200);
    expect(me.json.email).toBe('refresh-flow@example.com');
    // The new refresh token is itself a refresh token, not a bearer token.
    expect((await call('GET', '/auth/me', { token: refreshed.json.refreshToken })).status).toBe(401);
    expect(
      (await call('POST', '/auth/refresh', { body: { refreshToken: refreshed.json.refreshToken } }))
        .status,
    ).toBe(200);
  });
});
