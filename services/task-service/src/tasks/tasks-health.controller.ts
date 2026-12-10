import { Controller, Get } from '@nestjs/common';

/**
 * GET /tasks/health, open to callers without a token.
 *
 * It sits in its own controller so that TasksController keeps its class-level JWT
 * guard, and every route added there later is guarded by default. The module
 * lists this controller first: routes register in that order, so
 * `GET /tasks/:id` cannot capture "health".
 */
@Controller('tasks')
export class TasksHealthController {
  @Get('health')
  health() {
    return {
      service: 'task-service',
      status: 'healthy',
      timestamp: new Date().toISOString(),
    };
  }
}
