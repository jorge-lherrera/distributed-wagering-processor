import { MikroORM } from '@mikro-orm/core';
import { Migrator } from '@mikro-orm/migrations';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { Migration20261127200000_create_wagering_schema } from '../migrations/Migration20261127200000_create_wagering_schema';
import { Migration20261127200100_grant_application_role } from '../migrations/Migration20261127200100_grant_application_role';
import { Migration20261128100000_harden_wagering_schema } from '../migrations/Migration20261128100000_harden_wagering_schema';

const MIGRATIONS = [
  Migration20261127200000_create_wagering_schema,
  Migration20261127200100_grant_application_role,
  Migration20261128100000_harden_wagering_schema,
];

const COMMANDS = ['up', 'down', 'pending'] as const;
type Command = (typeof COMMANDS)[number];

function parseCommand(value: string | undefined): Command {
  const requested = value ?? 'up';
  const command = COMMANDS.find((candidate) => candidate === requested);
  if (command === undefined) {
    throw new Error(`Unknown command "${requested}". Use one of: ${COMMANDS.join(', ')}`);
  }
  return command;
}

async function main(): Promise<void> {
  const command = parseCommand(process.argv[2]);
  const clientUrl = process.env['MIGRATIONS_DATABASE_URL'] ?? process.env['DATABASE_URL'];
  if (clientUrl === undefined) {
    throw new Error('MIGRATIONS_DATABASE_URL or DATABASE_URL must be set');
  }
  const orm = await MikroORM.init({
    driver: PostgreSqlDriver,
    clientUrl,
    entities: [],
    discovery: { warnWhenNoEntities: false },
    extensions: [Migrator],
    migrations: {
      migrationsList: MIGRATIONS,
      transactional: true,
      allOrNothing: true,
      snapshot: false,
      silent: true,
    },
  });
  try {
    const migrator = orm.migrator;
    if (command === 'pending') {
      const pending = await migrator.getPending();
      process.stdout.write(`${JSON.stringify(pending.map((item) => item.name))}\n`);
      return;
    }
    const applied = command === 'up' ? await migrator.up() : await migrator.down();
    process.stdout.write(
      `${JSON.stringify({ command, migrations: applied.map((item) => item.name) })}\n`,
    );
  } finally {
    await orm.close(true);
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
}
