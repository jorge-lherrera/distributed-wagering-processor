import { Migration } from '@mikro-orm/migrations';

const APP_ROLE = 'wagering_app';

const CHECK_LEDGER_ENTRY_WITH_DIRECTION = `
  CREATE OR REPLACE FUNCTION fn_check_ledger_entry() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE
    t wager_transactions%ROWTYPE;
    reference_kind text;
    expected_direction text;
  BEGIN
    SELECT * INTO t FROM wager_transactions WHERE id = NEW.transaction_id;
    IF t.status <> 'PROCESSED' OR t.kind = 'LOSS' THEN
      RAISE EXCEPTION 'ledger entry % requires a PROCESSED balance-moving transaction', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF t.wallet_id <> NEW.wallet_id OR t.amount <> NEW.amount OR t.currency <> NEW.currency THEN
      RAISE EXCEPTION 'ledger entry % does not match its transaction', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF t.kind = 'ROLLBACK' THEN
      SELECT kind INTO reference_kind FROM wager_transactions WHERE id = t.reference_transaction_id;
      expected_direction := CASE WHEN reference_kind = 'BET' THEN 'CREDIT' ELSE 'DEBIT' END;
    ELSE
      expected_direction := CASE WHEN t.kind = 'BET' THEN 'DEBIT' ELSE 'CREDIT' END;
    END IF;
    IF NEW.direction <> expected_direction THEN
      RAISE EXCEPTION 'ledger entry % must be a % for a % transaction', NEW.id, expected_direction, t.kind
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM fn_assert_wallet_matches_ledger(NEW.wallet_id);
    RETURN NULL;
  END
  $$`;

const CHECK_LEDGER_ENTRY_ORIGINAL = `
  CREATE OR REPLACE FUNCTION fn_check_ledger_entry() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE
    t wager_transactions%ROWTYPE;
  BEGIN
    SELECT * INTO t FROM wager_transactions WHERE id = NEW.transaction_id;
    IF t.status <> 'PROCESSED' OR t.kind = 'LOSS' THEN
      RAISE EXCEPTION 'ledger entry % requires a PROCESSED balance-moving transaction', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF t.wallet_id <> NEW.wallet_id OR t.amount <> NEW.amount OR t.currency <> NEW.currency THEN
      RAISE EXCEPTION 'ledger entry % does not match its transaction', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    PERFORM fn_assert_wallet_matches_ledger(NEW.wallet_id);
    RETURN NULL;
  END
  $$`;

function guardWagerTransactionUpdate(extraImmutableColumns: string): string {
  return `
  CREATE OR REPLACE FUNCTION fn_guard_wager_transaction_update() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.id <> OLD.id
       OR NEW.provider_id <> OLD.provider_id
       OR NEW.external_transaction_id <> OLD.external_transaction_id
       OR NEW.idempotency_key <> OLD.idempotency_key
       OR NEW.payload_hash <> OLD.payload_hash
       OR NEW.wallet_id <> OLD.wallet_id
       OR NEW.player_id <> OLD.player_id
       OR NEW.round_id <> OLD.round_id
       OR NEW.game_id <> OLD.game_id
       OR NEW.kind <> OLD.kind
       OR NEW.amount <> OLD.amount
       OR NEW.currency <> OLD.currency
       OR NEW.reference_external_transaction_id IS DISTINCT FROM OLD.reference_external_transaction_id
       ${extraImmutableColumns}
       OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'wager transaction business columns are immutable'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD.status IN ('PROCESSED', 'REJECTED', 'FAILED') THEN
      RAISE EXCEPTION 'wager transaction % is terminal (%)', OLD.id, OLD.status
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF NOT (
      (OLD.status = 'PENDING'
         AND NEW.status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED'))
      OR (OLD.status = 'PENDING_REFERENCE'
         AND NEW.status IN ('PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED'))
    ) THEN
      RAISE EXCEPTION 'invalid wager transaction transition % -> %', OLD.status, NEW.status
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END
  $$`;
}

export class Migration20261128100000_harden_wagering_schema extends Migration {
  override name = 'Migration20261128100000_harden_wagering_schema';

  override up(): void {
    this.addSql('ALTER TABLE wager_transactions ADD COLUMN correlation_id text NULL');
    this.addSql(
      guardWagerTransactionUpdate('OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id'),
    );

    this.addSql(
      'ALTER TABLE wager_transactions DROP CONSTRAINT uq_wager_transactions__idempotency_key',
    );
    this.addSql(`
      ALTER TABLE wager_transactions
        ADD CONSTRAINT uq_wager_transactions__provider_idempotency_key
        UNIQUE (provider_id, idempotency_key)`);

    this.addSql('ALTER TABLE wallets ADD CONSTRAINT uq_wallets__id_currency UNIQUE (id, currency)');
    this.addSql(`
      ALTER TABLE wallet_ledger_entries
        ADD CONSTRAINT fk_wallet_ledger_entries__wallet_currency
        FOREIGN KEY (wallet_id, currency) REFERENCES wallets (id, currency)`);

    this.addSql(CHECK_LEDGER_ENTRY_WITH_DIRECTION);

    this.addSql(`
      CREATE FUNCTION fn_check_processed_transaction_has_entry() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM wallet_ledger_entries WHERE transaction_id = NEW.id) THEN
          RAISE EXCEPTION 'processed % transaction % has no ledger entry', NEW.kind, NEW.id
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NULL;
      END
      $$`);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_wager_transactions__processed_has_entry
        AFTER INSERT OR UPDATE OF status ON wager_transactions
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW
        WHEN (NEW.status = 'PROCESSED' AND NEW.kind <> 'LOSS')
        EXECUTE FUNCTION fn_check_processed_transaction_has_entry()`);

    this.addSql(`
      CREATE TABLE message_delivery_failures (
        consumer_name text NOT NULL,
        message_id text NOT NULL,
        failures integer NOT NULL,
        last_failure_at timestamptz NOT NULL,
        CONSTRAINT pk_message_delivery_failures PRIMARY KEY (consumer_name, message_id),
        CONSTRAINT ck_message_delivery_failures__failures_positive CHECK (failures >= 1)
      )`);
    this.addSql(`GRANT SELECT, INSERT ON message_delivery_failures TO ${APP_ROLE}`);
    this.addSql(
      `GRANT UPDATE (failures, last_failure_at) ON message_delivery_failures TO ${APP_ROLE}`,
    );
  }

  override down(): void {
    this.addSql('DROP TABLE IF EXISTS message_delivery_failures');

    this.addSql(
      'DROP TRIGGER IF EXISTS trg_wager_transactions__processed_has_entry ON wager_transactions',
    );
    this.addSql('DROP FUNCTION IF EXISTS fn_check_processed_transaction_has_entry()');
    this.addSql(CHECK_LEDGER_ENTRY_ORIGINAL);

    this.addSql(
      'ALTER TABLE wallet_ledger_entries DROP CONSTRAINT IF EXISTS fk_wallet_ledger_entries__wallet_currency',
    );
    this.addSql('ALTER TABLE wallets DROP CONSTRAINT IF EXISTS uq_wallets__id_currency');

    this.addSql(
      'ALTER TABLE wager_transactions DROP CONSTRAINT IF EXISTS uq_wager_transactions__provider_idempotency_key',
    );
    this.addSql(`
      ALTER TABLE wager_transactions
        ADD CONSTRAINT uq_wager_transactions__idempotency_key UNIQUE (idempotency_key)`);

    this.addSql(guardWagerTransactionUpdate(''));
    this.addSql('ALTER TABLE wager_transactions DROP COLUMN IF EXISTS correlation_id');
  }
}
