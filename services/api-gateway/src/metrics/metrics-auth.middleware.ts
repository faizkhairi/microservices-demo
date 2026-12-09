import { Injectable, NestMiddleware } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import { NextFunction, Request, Response } from 'express';

// The scheme name is case-insensitive (RFC 7235 section 2.1); the token is not.
const BEARER = /^Bearer +(.+)$/i;

/** Compares two strings in constant time, whatever their lengths. */
export function safeEqual(a: string, b: string): boolean {
  // Hashing gives equal-length buffers, which timingSafeEqual requires, and
  // keeps the length of the real token from leaking through timing.
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Optional bearer-token check for /metrics.
 *
 * With METRICS_TOKEN unset (or empty) the endpoint stays open, so the bundled
 * Prometheus, which scrapes without credentials, keeps working. When it is
 * set, the scraper must send `Authorization: Bearer <token>`. The variable is
 * read per request, so the check follows the process environment.
 */
@Injectable()
export class MetricsAuthMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const expected = process.env.METRICS_TOKEN;
    if (!expected) return next();

    const presented = BEARER.exec(req.headers.authorization ?? '')?.[1];
    if (presented !== undefined && safeEqual(presented, expected)) {
      return next();
    }

    res.setHeader('WWW-Authenticate', 'Bearer');
    res.status(401).json({ statusCode: 401, message: 'Unauthorized' });
  }
}
