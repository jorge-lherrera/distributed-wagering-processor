import { Migration } from '@mikro-orm/migrations';

const APP_ROLE = 'wagering_app';

export class Migration20261127200100_grant_application_role extends Migration {
  override name = 'Migration20261127200100_grant_application_role';

  override up(): void {
    this.addSql(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
          CREATE ROLE ${APP_ROLE} NOLOGIN;
        END IF;
      END
      $$`);
    this.addSql(
      `REVOKE ALL ON wallets, wager_transactions, wallet_ledger_entries, inbox_messages, outbox_messages FROM ${APP_ROLE}`,
    );
    this.addSql(`GRANT SELECT, INSERT ON wallets TO ${APP_ROLE}`);
    this.addSql(`GRANT UPDATE (balance, version, updated_at) ON wallets TO ${APP_ROLE}`);
    this.addSql(`GRANT SELECT, INSERT ON wager_transactions TO ${APP_ROLE}`);
    this.addSql(`
      GRANT UPDATE (status, reference_transaction_id, failure_code, observed_balance, attempts,
                    next_attempt_at, processed_at)
        ON wager_transactions TO ${APP_ROLE}`);
    this.addSql(`GRANT SELECT, INSERT ON wallet_ledger_entries TO ${APP_ROLE}`);
    this.addSql(`GRANT SELECT, INSERT ON inbox_messages TO ${APP_ROLE}`);
    this.addSql(`GRANT SELECT, INSERT ON outbox_messages TO ${APP_ROLE}`);
    this.addSql(`
      GRANT UPDATE (attempts, next_attempt_at, published_at, last_error)
        ON outbox_messages TO ${APP_ROLE}`);
  }

  override down(): void {
    this.addSql(
      `REVOKE ALL ON wallets, wager_transactions, wallet_ledger_entries, inbox_messages, outbox_messages FROM ${APP_ROLE}`,
    );
  }
}
