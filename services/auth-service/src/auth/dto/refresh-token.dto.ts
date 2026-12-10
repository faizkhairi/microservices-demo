import { IsString, MaxLength } from 'class-validator';

export class RefreshTokenDto {
  // A signed refresh token is a few hundred characters; the cap keeps an
  // oversized body away from the signature check and the hash.
  @IsString()
  @MaxLength(2048)
  refreshToken: string;
}
