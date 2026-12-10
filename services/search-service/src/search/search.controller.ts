import { BadRequestException, Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { SearchService } from './search.service';

@Controller('search')
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  /**
   * Searches the caller's own tasks. The user comes from the verified access
   * token only. A `userId` query key in any form (a value, empty, repeated or
   * `userId[]`) is rejected with 400, so an old caller that still passes one
   * fails loudly instead of silently getting different results.
   *
   * The guard is on this method, not the class, so `GET /search/health` stays open.
   */
  @Get()
  @UseGuards(AuthGuard('jwt'))
  search(
    @Query() params: Record<string, unknown>,
    @Req() req: { user: { userId: string } },
  ) {
    if ('userId' in params) {
      throw new BadRequestException('userId is not accepted: results are scoped to the authenticated user');
    }
    const query = typeof params.q === 'string' ? params.q : '';
    return this.searchService.search(query, req.user.userId);
  }

  @Get('health')
  health() {
    return this.searchService.healthCheck();
  }
}
