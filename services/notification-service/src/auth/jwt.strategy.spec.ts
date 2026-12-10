import { UnauthorizedException } from '@nestjs/common';
import { JwtStrategy } from './jwt.strategy';

describe('JwtStrategy.validate', () => {
  const strategy = new JwtStrategy();
  const validate = (payload: object) => strategy.validate(payload as any);

  it('returns the user for an access token', async () => {
    await expect(validate({ sub: 'u1', email: 'u1@example.com' })).resolves.toEqual({
      userId: 'u1',
      email: 'u1@example.com',
    });
  });

  it('rejects a token with a typ claim', async () => {
    await expect(validate({ sub: 'u1', typ: 'refresh' })).rejects.toThrow(UnauthorizedException);
  });

  // A missing subject would reach a query as `userId: undefined`, which Prisma
  // and the search filter treat as no filter at all.
  it.each([
    ['missing', {}],
    ['empty', { sub: '' }],
    ['null', { sub: null }],
    ['a number', { sub: 123 }],
    ['an object', { sub: {} }],
  ])('rejects a token whose sub is %s', async (_label, claims) => {
    await expect(validate({ email: 'u1@example.com', ...claims })).rejects.toThrow(UnauthorizedException);
  });
});
