import { SetMetadata } from '@nestjs/common';
import type { Request } from 'express';

export interface ProviderIdentity {
  providerId: string;
}

export interface ProviderIdentityPort {
  authenticate(request: Request): Promise<ProviderIdentity | undefined>;
}

export const PROVIDER_IDENTITY = Symbol('PROVIDER_IDENTITY');

export class NoopProviderIdentity implements ProviderIdentityPort {
  async authenticate(): Promise<ProviderIdentity | undefined> {
    return undefined;
  }
}

export const IS_PUBLIC = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);
