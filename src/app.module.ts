import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import type { Env } from './config/env';
import { MessagingModule } from './modules/messaging/messaging.module';
import { WageringModule } from './modules/wagering/wagering.module';
import {
  AnonymousProviderIdentity,
  ProviderAuthGuard,
  ProviderIdentity,
} from './shared/infrastructure/auth/provider-auth.guard';
import { CoreModule } from './shared/infrastructure/core.module';
import { DatabaseModule } from './shared/infrastructure/database/database.module';
import { HealthModule } from './shared/infrastructure/health/health.module';
import { ProblemDetailsFilter } from './shared/infrastructure/http/problem-details.filter';
import { LoggingModule } from './shared/infrastructure/logging/logging.module';
import { MetricsModule } from './shared/infrastructure/metrics/metrics.module';
import { SqsModule } from './shared/infrastructure/sqs/sqs.module';

@Module({})
export class AppModule {
  static register(env: Env): DynamicModule {
    return {
      module: AppModule,
      imports: [
        LoggingModule.forRoot(env),
        MetricsModule,
        CoreModule.forRoot(env),
        DatabaseModule.forRoot(env),
        SqsModule.forRoot(env),
        HealthModule,
        MessagingModule,
        WageringModule,
      ],
      providers: [
        { provide: ProviderIdentity, useClass: AnonymousProviderIdentity },
        { provide: APP_GUARD, useClass: ProviderAuthGuard },
        { provide: APP_FILTER, useClass: ProblemDetailsFilter },
      ],
    };
  }
}
