import { Controller, Get } from '@nestjs/common';

/**
 * GET /users/health, open to callers without a token.
 *
 * It sits in its own controller so that UsersController keeps its class-level JWT
 * guard, and every route added there later is guarded by default. The module
 * lists this controller first: routes register in that order, so
 * `GET /users/:id` cannot capture "health".
 */
@Controller('users')
export class UsersHealthController {
  @Get('health')
  health() {
    return {
      service: 'user-service',
      status: 'healthy',
      timestamp: new Date().toISOString(),
    };
  }
}
