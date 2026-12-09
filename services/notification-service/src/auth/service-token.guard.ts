import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';

/** Value of the `typ` claim on tokens that internal services sign for themselves. */
export const SERVICE_TOKEN_TYP = 'service';

/**
 * Lets only service callers through. Run it after `AuthGuard('jwt')`, which
 * puts the verified token claims on `req.user`. Tokens that auth-service
 * issues to users have no `typ` claim, so they are rejected with 403.
 */
@Injectable()
export class ServiceTokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest().user;
    if (user?.typ !== SERVICE_TOKEN_TYP) {
      throw new ForbiddenException('This route is for service callers only');
    }
    return true;
  }
}
