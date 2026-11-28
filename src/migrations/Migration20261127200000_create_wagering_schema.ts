import { Migration } from '@mikro-orm/migrations';

export class Migration20261127200000_create_wagering_schema extends Migration {
  override name = 'Migration20261127200000_create_wagering_schema';

  override up(): void {
    this.addSql(`
      CREATE TABLE wallets (
        id uuid NOT NULL,
        player_id uuid NOT NULL,
        currency char(3) NOT NULL,
        balance numeric(19, 2) NOT NULL,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_wallets PRIMARY KEY (id),
        CONSTRAINT uq_wallets__player_id_currency UNIQUE (player_id, currency),
        CONSTRAINT ck_wallets__balance_non_negative CHECK (balance >= 0),
        CONSTRAINT ck_wallets__version_positive CHECK (version >= 1),
        CONSTRAINT ck_wallets__currency_format CHECK (currency ~ '^[A-Z]{3}$')
      )`);

    this.addSql(`
      CREATE TABLE wager_transactions (
        id uuid NOT NULL,
        provider_id text NOT NULL,
        external_transaction_id text NOT NULL,
        idempotency_key text NOT NULL,
        payload_hash text NOT NULL,
        wallet_id uuid NOT NULL,
        player_id uuid NOT NULL,
        round_id text NOT NULL,
        game_id text NOT NULL,
        kind text NOT NULL,
        amount numeric(19, 2) NOT NULL,
        currency char(3) NOT NULL,
        reference_external_transaction_id text NULL,
        reference_transaction_id uuid NULL,
        status text NOT NULL,
        failure_code text NULL,
        observed_balance numeric(19, 2) NULL,
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NULL,
        created_at timestamptz NOT NULL,
        processed_at timestamptz NULL,
        CONSTRAINT pk_wager_transactions PRIMARY KEY (id),
        CONSTRAINT fk_wager_transactions__wallets FOREIGN KEY (wallet_id) REFERENCES wallets (id),
        CONSTRAINT fk_wager_transactions__reference FOREIGN KEY (reference_transaction_id)
          REFERENCES wager_transactions (id),
        CONSTRAINT uq_wager_transactions__idempotency_key UNIQUE (idempotency_key),
        CONSTRAINT uq_wager_transactions__provider_external
          UNIQUE (provider_id, external_transaction_id),
        CONSTRAINT ck_wager_transactions__kind
          CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        CONSTRAINT ck_wager_transactions__status
          CHECK (status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        CONSTRAINT ck_wager_transactions__currency_format CHECK (currency ~ '^[A-Z]{3}$'),
        CONSTRAINT ck_wager_transactions__amount_non_negative CHECK (amount >= 0),
        CONSTRAINT ck_wager_transactions__amount_positive_when_moving
          CHECK (kind = 'LOSS' OR amount > 0),
        CONSTRAINT ck_wager_transactions__reference_required
          CHECK (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
        CONSTRAINT ck_wager_transactions__reference_forbidden
          CHECK (kind NOT IN ('OPENING', 'BET') OR reference_external_transaction_id IS NULL),
        CONSTRAINT ck_wager_transactions__failure_code_iff_unsuccessful
          CHECK ((status IN ('REJECTED', 'FAILED')) = (failure_code IS NOT NULL)),
        CONSTRAINT ck_wager_transactions__processed_reference_resolved
          CHECK (status <> 'PROCESSED' OR reference_external_transaction_id IS NULL
                 OR reference_transaction_id IS NOT NULL),
        CONSTRAINT ck_wager_transactions__terminal_has_processed_at
          CHECK ((status IN ('PROCESSED', 'REJECTED', 'FAILED')) = (processed_at IS NOT NULL)),
        CONSTRAINT ck_wager_transactions__pending_reference_scheduled
          CHECK (status <> 'PENDING_REFERENCE' OR next_attempt_at IS NOT NULL),
        CONSTRAINT ck_wager_transactions__observed_balance_non_negative
          CHECK (observed_balance IS NULL OR observed_balance >= 0),
        CONSTRAINT ck_wager_transactions__attempts_non_negative CHECK (attempts >= 0)
      )`);
    this.addSql(`
      CREATE UNIQUE INDEX uq_wager_transactions__single_reversal
        ON wager_transactions (reference_transaction_id, kind)
        WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK')`);
    this.addSql(`
      CREATE INDEX ix_wager_transactions__pending_reference_due
        ON wager_transactions (next_attempt_at)
        WHERE status = 'PENDING_REFERENCE'`);
    this.addSql(`CREATE INDEX ix_wager_transactions__wallet_id ON wager_transactions (wallet_id)`);
    this.addSql(`
      CREATE INDEX ix_wager_transactions__reference_transaction_id
        ON wager_transactions (reference_transaction_id)
        WHERE reference_transaction_id IS NOT NULL`);

    this.addSql(`
      CREATE TABLE wallet_ledger_entries (
        id uuid NOT NULL,
        wallet_id uuid NOT NULL,
        transaction_id uuid NOT NULL,
        wallet_version integer NOT NULL,
        direction text NOT NULL,
        amount numeric(19, 2) NOT NULL,
        currency char(3) NOT NULL,
        balance_before numeric(19, 2) NOT NULL,
        balance_after numeric(19, 2) NOT NULL,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_wallet_ledger_entries PRIMARY KEY (id),
        CONSTRAINT fk_wallet_ledger_entries__wallets FOREIGN KEY (wallet_id) REFERENCES wallets (id),
        CONSTRAINT fk_wallet_ledger_entries__wager_transactions FOREIGN KEY (transaction_id)
          REFERENCES wager_transactions (id),
        CONSTRAINT uq_wallet_ledger_entries__transaction_wallet UNIQUE (transaction_id, wallet_id),
        CONSTRAINT uq_wallet_ledger_entries__wallet_version UNIQUE (wallet_id, wallet_version),
        CONSTRAINT ck_wallet_ledger_entries__direction CHECK (direction IN ('DEBIT', 'CREDIT')),
        CONSTRAINT ck_wallet_ledger_entries__amount_positive CHECK (amount > 0),
        CONSTRAINT ck_wallet_ledger_entries__balances_non_negative
          CHECK (balance_before >= 0 AND balance_after >= 0),
        CONSTRAINT ck_wallet_ledger_entries__arithmetic
          CHECK ((direction = 'CREDIT' AND balance_after = balance_before + amount)
              OR (direction = 'DEBIT' AND balance_after = balance_before - amount)),
        CONSTRAINT ck_wallet_ledger_entries__version_positive CHECK (wallet_version >= 1),
        CONSTRAINT ck_wallet_ledger_entries__currency_format CHECK (currency ~ '^[A-Z]{3}$')
      )`);

    this.addSql(`
      CREATE TABLE inbox_messages (
        consumer_name text NOT NULL,
        message_id text NOT NULL,
        payload_hash text NOT NULL,
        received_at timestamptz NOT NULL,
        processed_at timestamptz NULL,
        CONSTRAINT pk_inbox_messages PRIMARY KEY (consumer_name, message_id)
      )`);

    this.addSql(`
      CREATE TABLE outbox_messages (
        id uuid NOT NULL,
        position bigint GENERATED ALWAYS AS IDENTITY,
        aggregate_id uuid NOT NULL,
        event_type text NOT NULL,
        event_version integer NOT NULL,
        payload jsonb NOT NULL,
        occurred_at timestamptz NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz NULL,
        published_at timestamptz NULL,
        last_error text NULL,
        CONSTRAINT pk_outbox_messages PRIMARY KEY (id),
        CONSTRAINT uq_outbox_messages__position UNIQUE (position),
        CONSTRAINT ck_outbox_messages__attempts_non_negative CHECK (attempts >= 0),
        CONSTRAINT ck_outbox_messages__pending_scheduled
          CHECK (published_at IS NOT NULL OR next_attempt_at IS NOT NULL)
      )`);
    this.addSql(`
      CREATE INDEX ix_outbox_messages__pending_by_aggregate
        ON outbox_messages (aggregate_id, position)
        WHERE published_at IS NULL`);
    this.addSql(`
      CREATE INDEX ix_outbox_messages__pending_due
        ON outbox_messages (next_attempt_at, position)
        WHERE published_at IS NULL`);

    this.addSql(`
      CREATE FUNCTION fn_reject_modification() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION '% on % is not allowed: rows are immutable', TG_OP, TG_TABLE_NAME
          USING ERRCODE = 'restrict_violation';
      END
      $$`);

    this.addSql(`
      CREATE TRIGGER trg_wallet_ledger_entries__immutable
        BEFORE UPDATE OR DELETE ON wallet_ledger_entries
        FOR EACH ROW EXECUTE FUNCTION fn_reject_modification()`);
    this.addSql(`
      CREATE TRIGGER trg_wallet_ledger_entries__no_truncate
        BEFORE TRUNCATE ON wallet_ledger_entries
        FOR EACH STATEMENT EXECUTE FUNCTION fn_reject_modification()`);
    this.addSql(`
      CREATE TRIGGER trg_wager_transactions__no_delete
        BEFORE DELETE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION fn_reject_modification()`);
    this.addSql(`
      CREATE TRIGGER trg_wager_transactions__no_truncate
        BEFORE TRUNCATE ON wager_transactions
        FOR EACH STATEMENT EXECUTE FUNCTION fn_reject_modification()`);
    this.addSql(`
      CREATE TRIGGER trg_wallets__no_delete
        BEFORE DELETE ON wallets
        FOR EACH ROW EXECUTE FUNCTION fn_reject_modification()`);
    this.addSql(`
      CREATE TRIGGER trg_wallets__no_truncate
        BEFORE TRUNCATE ON wallets
        FOR EACH STATEMENT EXECUTE FUNCTION fn_reject_modification()`);

    this.addSql(`
      CREATE FUNCTION fn_guard_wallet_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id <> OLD.id OR NEW.player_id <> OLD.player_id OR NEW.currency <> OLD.currency
           OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'wallet identity columns are immutable'
            USING ERRCODE = 'restrict_violation';
        END IF;
        IF (NEW.balance <> OLD.balance) AND NEW.version <> OLD.version + 1 THEN
          RAISE EXCEPTION 'wallet version must increase by one when the balance changes'
            USING ERRCODE = 'check_violation';
        END IF;
        IF (NEW.balance = OLD.balance) AND NEW.version <> OLD.version THEN
          RAISE EXCEPTION 'wallet version changes only with the balance'
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END
      $$`);
    this.addSql(`
      CREATE TRIGGER trg_wallets__guard_update
        BEFORE UPDATE ON wallets
        FOR EACH ROW EXECUTE FUNCTION fn_guard_wallet_update()`);

    this.addSql(`
      CREATE FUNCTION fn_guard_wager_transaction_update() RETURNS trigger LANGUAGE plpgsql AS $$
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
      $$`);
    this.addSql(`
      CREATE TRIGGER trg_wager_transactions__guard_update
        BEFORE UPDATE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION fn_guard_wager_transaction_update()`);

    this.addSql(`
      CREATE FUNCTION fn_assert_wallet_matches_ledger(target_wallet uuid) RETURNS void
      LANGUAGE plpgsql AS $$
      DECLARE
        w wallets%ROWTYPE;
        last_entry wallet_ledger_entries%ROWTYPE;
        previous_entry wallet_ledger_entries%ROWTYPE;
      BEGIN
        SELECT * INTO w FROM wallets WHERE id = target_wallet;
        IF NOT FOUND THEN
          RETURN;
        END IF;
        SELECT * INTO last_entry FROM wallet_ledger_entries
          WHERE wallet_id = target_wallet ORDER BY wallet_version DESC LIMIT 1;
        IF NOT FOUND THEN
          IF w.balance <> 0 THEN
            RAISE EXCEPTION 'wallet % has balance % but no ledger entries', w.id, w.balance
              USING ERRCODE = 'check_violation';
          END IF;
          RETURN;
        END IF;
        IF last_entry.balance_after <> w.balance OR last_entry.wallet_version <> w.version THEN
          RAISE EXCEPTION 'wallet % (balance %, version %) does not match its last ledger entry (balance %, version %)',
            w.id, w.balance, w.version, last_entry.balance_after, last_entry.wallet_version
            USING ERRCODE = 'check_violation';
        END IF;
        SELECT * INTO previous_entry FROM wallet_ledger_entries
          WHERE wallet_id = target_wallet AND wallet_version < last_entry.wallet_version
          ORDER BY wallet_version DESC LIMIT 1;
        IF FOUND AND previous_entry.balance_after <> last_entry.balance_before THEN
          RAISE EXCEPTION 'ledger chain of wallet % is broken at version %', w.id, last_entry.wallet_version
            USING ERRCODE = 'check_violation';
        END IF;
        IF NOT FOUND AND last_entry.balance_before <> 0 THEN
          RAISE EXCEPTION 'first ledger entry of wallet % must start from zero', w.id
            USING ERRCODE = 'check_violation';
        END IF;
      END
      $$`);

    this.addSql(`
      CREATE FUNCTION fn_check_ledger_entry() RETURNS trigger LANGUAGE plpgsql AS $$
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
      $$`);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_wallet_ledger_entries__consistent
        AFTER INSERT ON wallet_ledger_entries
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fn_check_ledger_entry()`);

    this.addSql(`
      CREATE FUNCTION fn_check_wallet_balance() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM fn_assert_wallet_matches_ledger(NEW.id);
        RETURN NULL;
      END
      $$`);
    this.addSql(`
      CREATE CONSTRAINT TRIGGER trg_wallets__consistent
        AFTER INSERT OR UPDATE ON wallets
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fn_check_wallet_balance()`);
  }

  override down(): void {
    this.addSql('DROP TABLE IF EXISTS outbox_messages');
    this.addSql('DROP TABLE IF EXISTS inbox_messages');
    this.addSql('DROP TABLE IF EXISTS wallet_ledger_entries');
    this.addSql('DROP TABLE IF EXISTS wager_transactions');
    this.addSql('DROP TABLE IF EXISTS wallets');
    this.addSql('DROP FUNCTION IF EXISTS fn_check_wallet_balance()');
    this.addSql('DROP FUNCTION IF EXISTS fn_check_ledger_entry()');
    this.addSql('DROP FUNCTION IF EXISTS fn_assert_wallet_matches_ledger(uuid)');
    this.addSql('DROP FUNCTION IF EXISTS fn_guard_wager_transaction_update()');
    this.addSql('DROP FUNCTION IF EXISTS fn_guard_wallet_update()');
    this.addSql('DROP FUNCTION IF EXISTS fn_reject_modification()');
  }
}
