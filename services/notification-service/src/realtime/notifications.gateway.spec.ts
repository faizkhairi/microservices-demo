import { JwtService } from '@nestjs/jwt';
import { NotificationsGateway } from './notifications.gateway';

describe('NotificationsGateway', () => {
  let gateway: NotificationsGateway;
  let jwtService: JwtService;
  const secret = 'test-secret-value-for-jest'.padEnd(40, 'x'); // the services require 32 characters or more
  /** Signs like auth-service does: `iss` is auth-service unless a test overrides it. */
  const sign = (claims: object, opts: object = {}) =>
    jwtService.sign(claims, { issuer: 'auth-service', ...opts });

  beforeEach(() => {
    process.env.JWT_SECRET = secret;
    jwtService = new JwtService({ secret });
    gateway = new NotificationsGateway(jwtService);
  });

  const makeSocket = (overrides: Partial<{
    auth: Record<string, unknown>;
    headers: Record<string, unknown>;
    query: Record<string, unknown>;
  }> = {}) => {
    const socket: any = {
      id: 'socket-1',
      data: {},
      handshake: {
        auth: overrides.auth ?? {},
        headers: overrides.headers ?? {},
        query: overrides.query ?? {},
      },
      join: jest.fn().mockResolvedValue(undefined),
      emit: jest.fn(),
      disconnect: jest.fn(),
    };
    return socket;
  };

  describe('handleConnection', () => {
    it('joins the per-user room and confirms connection for a valid token in handshake.auth', async () => {
      const token = sign({ sub: 'user-1', email: 'user@example.com' });
      const socket = makeSocket({ auth: { token } });

      await gateway.handleConnection(socket);

      expect(socket.join).toHaveBeenCalledWith('user:user-1');
      expect(socket.emit).toHaveBeenCalledWith('connected', { userId: 'user-1', socketId: 'socket-1' });
      expect(socket.disconnect).not.toHaveBeenCalled();
    });

    it('accepts a Bearer-prefixed token from the Authorization header', async () => {
      const token = sign({ sub: 'user-2', email: 'user2@example.com' });
      const socket = makeSocket({ headers: { authorization: `Bearer ${token}` } });

      await gateway.handleConnection(socket);

      expect(socket.join).toHaveBeenCalledWith('user:user-2');
    });

    it('rejects a valid token that is only in the query string', async () => {
      const token = sign({ sub: 'user-3', email: 'user3@example.com' });
      const socket = makeSocket({ query: { token } });

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('ignores a query string token when handshake.auth carries a different, valid one', async () => {
      const authToken = sign({ sub: 'user-3', email: 'user3@example.com' });
      const queryToken = sign({ sub: 'attacker', email: 'attacker@example.com' });
      const socket = makeSocket({ auth: { token: authToken }, query: { token: queryToken } });

      await gateway.handleConnection(socket);

      expect(socket.join).toHaveBeenCalledWith('user:user-3');
      expect(socket.join).not.toHaveBeenCalledWith('user:attacker');
    });

    it('disconnects the client when no token is present', async () => {
      const socket = makeSocket();

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('disconnects the client when the token is invalid', async () => {
      const socket = makeSocket({ auth: { token: 'not-a-real-jwt' } });

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
    });

    it('disconnects the client when the token is signed with HS512 and the right secret', async () => {
      const token = sign({ sub: 'user-5', email: 'user5@example.com' }, { algorithm: 'HS512' });
      const socket = makeSocket({ auth: { token } });

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('disconnects the client when the token is a service token', async () => {
      const token = sign({ sub: 'queue-worker', typ: 'service', aud: 'notification-service' });
      const socket = makeSocket({ auth: { token } });

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    it.each([
      ['has no sub', { email: 'user8@example.com' }],
      ['has an empty sub', { sub: '', email: 'user8@example.com' }],
      ['has a numeric sub', { sub: 42, email: 'user8@example.com' }],
      ['has an object sub', { sub: { id: 'user-8' }, email: 'user8@example.com' }],
    ])('disconnects the client when the token %s', async (_label, claims) => {
      const token = sign(claims);
      const socket = makeSocket({ auth: { token } });

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('disconnects the client when the token is a refresh token', async () => {
      const token = sign({ sub: 'user-6', email: 'user6@example.com', typ: 'refresh' });
      const socket = makeSocket({ auth: { token } });

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('disconnects the client when the token has no issuer', async () => {
      const token = jwtService.sign({ sub: 'user-7', email: 'user7@example.com' });
      const socket = makeSocket({ auth: { token } });

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('disconnects the client when the token comes from another issuer', async () => {
      const token = sign({ sub: 'user-8', email: 'user8@example.com' }, { issuer: 'queue-worker' });
      const socket = makeSocket({ auth: { token } });

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('disconnects the client when the token was signed with SERVICE_JWT_SECRET', async () => {
      const token = new JwtService({ secret: process.env.SERVICE_JWT_SECRET }).sign(
        { sub: 'user-9', email: 'user9@example.com' },
        { issuer: 'auth-service' },
      );
      const socket = makeSocket({ auth: { token } });

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
      expect(socket.join).not.toHaveBeenCalled();
    });

    it('disconnects the client when the token was signed with a different secret', async () => {
      const otherJwt = new JwtService({ secret: 'a-different-secret' });
      const token = otherJwt.sign({ sub: 'user-4', email: 'user4@example.com' });
      const socket = makeSocket({ auth: { token } });

      await gateway.handleConnection(socket);

      expect(socket.disconnect).toHaveBeenCalledWith(true);
    });
  });

  describe('emitToUser', () => {
    it('does nothing when the socket.io server has not been initialized yet', () => {
      expect(() =>
        gateway.emitToUser('user-1', {
          id: 'n-1',
          userId: 'user-1',
          type: 'INFO',
          channel: 'IN_APP',
          subject: null,
          message: 'hi',
          read: false,
          createdAt: new Date(),
        }),
      ).not.toThrow();
    });

    it('emits the notification to the user-scoped room when the server is initialized', () => {
      const emit = jest.fn();
      const to = jest.fn().mockReturnValue({ emit });
      (gateway as any).server = { to };

      const notification = {
        id: 'n-1',
        userId: 'user-1',
        type: 'INFO',
        channel: 'IN_APP',
        subject: null,
        message: 'hi',
        read: false,
        createdAt: new Date(),
      };
      gateway.emitToUser('user-1', notification);

      expect(to).toHaveBeenCalledWith('user:user-1');
      expect(emit).toHaveBeenCalledWith('notification', notification);
    });
  });
});
