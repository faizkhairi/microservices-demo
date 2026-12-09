import { ServiceJwtStrategy } from './service-jwt.strategy';

describe('service secret separation', () => {
  const saved = { jwt: process.env.JWT_SECRET, service: process.env.SERVICE_JWT_SECRET };

  afterEach(() => {
    process.env.JWT_SECRET = saved.jwt;
    process.env.SERVICE_JWT_SECRET = saved.service;
  });

  it('refuses to start the service strategy when SERVICE_JWT_SECRET equals JWT_SECRET', () => {
    process.env.JWT_SECRET = 'alpha-bravo-charlie-delta-echo-foxtrot';
    process.env.SERVICE_JWT_SECRET = process.env.JWT_SECRET;

    expect(() => new ServiceJwtStrategy()).toThrow(/SERVICE_JWT_SECRET must be different from JWT_SECRET/);
  });

  it('starts the service strategy when the two secrets differ', () => {
    process.env.JWT_SECRET = 'alpha-bravo-charlie-delta-echo-foxtrot';
    process.env.SERVICE_JWT_SECRET = 'golf-hotel-india-juliet-kilo-lima-mike';

    expect(() => new ServiceJwtStrategy()).not.toThrow();
  });
});
