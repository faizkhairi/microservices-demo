import { validate } from 'class-validator';
import { RefreshTokenDto } from './refresh-token.dto';

const dtoWith = (refreshToken: unknown) => {
  const dto = new RefreshTokenDto();
  (dto as unknown as { refreshToken: unknown }).refreshToken = refreshToken;
  return dto;
};

describe('RefreshTokenDto', () => {
  it('accepts a token of exactly 2048 characters', async () => {
    expect(await validate(dtoWith('a'.repeat(2048)))).toHaveLength(0);
  });

  it('rejects a token of 2049 characters with a maxLength error', async () => {
    const errors = await validate(dtoWith('a'.repeat(2049)));

    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('refreshToken');
    expect(errors[0].constraints).toHaveProperty('maxLength');
  });

  it.each([[undefined], [123], [null], [{}]])('rejects a non-string value (%p)', async (value) => {
    const errors = await validate(dtoWith(value));

    expect(errors).toHaveLength(1);
    expect(errors[0].constraints).toHaveProperty('isString');
  });
});
