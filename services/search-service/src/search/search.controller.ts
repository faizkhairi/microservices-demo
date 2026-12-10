import { BadRequestException, Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { SearchService } from './search.service';

/** Longest `q` accepted, in UTF-16 code units; a longer one is a 400, not a slow multi_match. */
export const MAX_QUERY_LENGTH = 256;

@Controller('search')
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  /**
   * Searches the caller's own tasks. The user comes from the verified access
   * token only. A `userId` query key in any form (a value, empty, repeated or
   * `userId[]`) is rejected with 400, so an old caller that still passes one
   * fails loudly instead of silently getting different results. `q` must be
   * one string of at most 256 characters, otherwise 400 (no silent coercion).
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
    const { q } = params;
    if (q !== undefined && typeof q !== 'string') {
      throw new BadRequestException('q must be a single string');
    }
    const query = q ?? '';
    if (query.length > MAX_QUERY_LENGTH) {
      throw new BadRequestException(`q must be at most ${MAX_QUERY_LENGTH} characters`);
    }
    return this.searchService.search(query, req.user.userId);
  }

  @Get('health')
  health() {
    return this.searchService.healthCheck();
  }
}
