import { MikroORM } from '@mikro-orm/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { type DynamicModule, Module, type OnModuleInit } from '@nestjs/common';
import type { Env } from '../../../config/env';

const CONNECT_TIMEOUT_MS = 5000;

@Module({})
export class DatabaseModule implements OnModuleInit {
  constructor(private readonly orm: MikroORM) {}

  static forRoot(env: Env): DynamicModule {
    return {
      module: DatabaseModule,
      imports: [
        MikroOrmModule.forRoot({
          driver: PostgreSqlDriver,
          clientUrl: env.DATABASE_URL,
          autoLoadEntities: true,
          entities: [],
          discovery: { warnWhenNoEntities: false },
          ensureDatabase: false,
          pool: { min: 0, max: env.DATABASE_POOL_MAX },
          driverOptions: {
            connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
            lock_timeout: env.DATABASE_LOCK_TIMEOUT_MS,
            statement_timeout: env.DATABASE_STATEMENT_TIMEOUT_MS,
            idle_in_transaction_session_timeout: env.DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS,
            application_name: `wagering:${env.INSTANCE_ID}`,
          },
        }),
      ],
    };
  }

  async onModuleInit(): Promise<void> {
    await this.orm.connect();
  }
}
