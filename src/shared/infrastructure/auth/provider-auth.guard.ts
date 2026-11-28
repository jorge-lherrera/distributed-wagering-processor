import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';

export interface ProviderPrincipal {
  providerId: string;
}

export abstract class ProviderIdentity {
  abstract authenticate(request: Request): Promise<ProviderPrincipal | undefined>;
}

export class AnonymousProviderIdentity extends ProviderIdentity {
  authenticate(): Promise<ProviderPrincipal | undefined> {
    return Promise.resolve(undefined);
  }
}

const OPEN_PATHS = ['/health/', '/metrics'];

@Injectable()
export class ProviderAuthGuard implements CanActivate {
  constructor(private readonly identity: ProviderIdentity) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<Request & { principal?: ProviderPrincipal }>();
    if (OPEN_PATHS.some((path) => request.path.startsWith(path))) {
      return true;
    }
    const principal = await this.identity.authenticate(request);
    if (principal !== undefined) {
      request.principal = principal;
    }
    return true;
  }
}
