import { Migration } from '@mikro-orm/migrations';

export class Migration20261202000000_initial_schema extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      CREATE TABLE wallets (
        id          uuid           PRIMARY KEY,
        player_id   uuid           NOT NULL,
        currency    char(3)        NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
        balance     numeric(20,2)  NOT NULL CHECK (balance >= 0),
        version     integer        NOT NULL CHECK (version >= 1),
        created_at  timestamptz    NOT NULL DEFAULT now(),
        updated_at  timestamptz    NOT NULL DEFAULT now(),
        CONSTRAINT wallets_player_currency_uq UNIQUE (player_id, currency),
        CONSTRAINT wallets_id_currency_uq     UNIQUE (id, currency)
      );
    `);

    this.addSql(`
      CREATE TABLE wager_transactions (
        id                                 uuid           PRIMARY KEY,
        provider_id                        text           NOT NULL,
        external_transaction_id            text           NOT NULL,  
        idempotency_key                    text           NOT NULL,
        payload_hash                       char(64)       NOT NULL, 
        wallet_id                          uuid           NOT NULL,
        player_id                          uuid           NOT NULL,
        round_id                           text           NOT NULL,
        game_id                            text           NOT NULL,
        kind                               text           NOT NULL
          CHECK (kind IN ('OPENING','BET','WIN','LOSS','REFUND','ROLLBACK')),
        amount                             numeric(20,2)  NOT NULL CHECK (amount >= 0),
        currency                           char(3)        NOT NULL,
        reference_external_transaction_id  text,          
        reference_transaction_id           uuid           REFERENCES wager_transactions(id), 
        status                             text           NOT NULL
          CHECK (status IN ('PENDING','PENDING_REFERENCE','PROCESSED','REJECTED','FAILED')),
        failure_code                       text,
        balance_after                      numeric(20,2)  CHECK (balance_after >= 0),
        attempts                           integer        NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at                    timestamptz,
        created_at                         timestamptz    NOT NULL DEFAULT now(),
        processed_at                       timestamptz,

        CONSTRAINT wager_tx_provider_external_uq UNIQUE (provider_id, external_transaction_id),
        CONSTRAINT wager_tx_idempotency_key_uq   UNIQUE (idempotency_key),
        CONSTRAINT wager_tx_id_wallet_uq         UNIQUE (id, wallet_id),
        CONSTRAINT wager_tx_wallet_currency_fk
          FOREIGN KEY (wallet_id, currency) REFERENCES wallets (id, currency),

        CONSTRAINT wager_tx_reference_required_ck
          CHECK (kind NOT IN ('REFUND','ROLLBACK') OR reference_external_transaction_id IS NOT NULL),
        CONSTRAINT wager_tx_processed_ck
          CHECK (status <> 'PROCESSED' OR processed_at IS NOT NULL),
        CONSTRAINT wager_tx_failure_code_ck
          CHECK ((status IN ('REJECTED','FAILED')) = (failure_code IS NOT NULL))
      );
    `);

    this.addSql(`
      CREATE UNIQUE INDEX wager_tx_single_reversal_uq
        ON wager_transactions (reference_transaction_id, kind)
        WHERE status = 'PROCESSED' AND kind IN ('REFUND','ROLLBACK');
    `);

    this.addSql(`
      CREATE INDEX wager_tx_pending_reference_idx
        ON wager_transactions (next_attempt_at)
        WHERE status = 'PENDING_REFERENCE';
    `);

    this.addSql(`
      CREATE FUNCTION wager_tx_forbid_terminal_change() RETURNS trigger AS $$
      BEGIN
        IF OLD.status IN ('PROCESSED','REJECTED','FAILED') THEN
          RAISE EXCEPTION 'wager_transaction % is terminal (%) and cannot be modified', OLD.id, OLD.status
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);

    this.addSql(`
      CREATE TRIGGER wager_tx_terminal_guard
        BEFORE UPDATE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION wager_tx_forbid_terminal_change();
    `);

    this.addSql(`
      CREATE TRIGGER wager_tx_no_delete
        BEFORE DELETE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION wager_tx_forbid_terminal_change();
    `);

    this.addSql(`
      CREATE TABLE wallet_ledger_entries (
        seq             bigint         GENERATED ALWAYS AS IDENTITY UNIQUE,
        id              uuid           PRIMARY KEY,
        wallet_id       uuid           NOT NULL,
        transaction_id  uuid           NOT NULL,
        direction       text           NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
        amount          numeric(20,2)  NOT NULL CHECK (amount > 0),  -- lançamento de zero não existe
        currency        char(3)        NOT NULL,
        balance_before  numeric(20,2)  NOT NULL CHECK (balance_before >= 0),
        balance_after   numeric(20,2)  NOT NULL CHECK (balance_after >= 0),
        wallet_version  integer        NOT NULL CHECK (wallet_version >= 1),
        created_at      timestamptz    NOT NULL DEFAULT now(),

        CONSTRAINT ledger_one_entry_per_tx_uq   UNIQUE (transaction_id),
        CONSTRAINT ledger_wallet_version_uq     UNIQUE (wallet_id, wallet_version),
        CONSTRAINT ledger_wallet_currency_fk
          FOREIGN KEY (wallet_id, currency) REFERENCES wallets (id, currency),
        CONSTRAINT ledger_tx_wallet_fk
          FOREIGN KEY (transaction_id, wallet_id) REFERENCES wager_transactions (id, wallet_id),
        CONSTRAINT ledger_arithmetic_ck CHECK (
          (direction = 'CREDIT' AND balance_after = balance_before + amount) OR
          (direction = 'DEBIT'  AND balance_after = balance_before - amount)
        )
      );
    `);

    this.addSql(`CREATE INDEX ledger_wallet_seq_idx ON wallet_ledger_entries (wallet_id, seq);`);

    this.addSql(`
      CREATE FUNCTION ledger_forbid_mutation() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'wallet_ledger_entries is append-only (% not allowed)', TG_OP
          USING ERRCODE = 'check_violation';
      END;
      $$ LANGUAGE plpgsql;
    `);

    this.addSql(`
      CREATE TRIGGER ledger_no_update_delete
        BEFORE UPDATE OR DELETE ON wallet_ledger_entries
        FOR EACH ROW EXECUTE FUNCTION ledger_forbid_mutation();
    `);

    this.addSql(`
      CREATE TRIGGER ledger_no_truncate
        BEFORE TRUNCATE ON wallet_ledger_entries
        FOR EACH STATEMENT EXECUTE FUNCTION ledger_forbid_mutation();
    `);

     this.addSql(`
      CREATE TABLE inbox_messages (
        consumer_name  text         NOT NULL,
        message_id     text         NOT NULL,
        payload_hash   char(64)     NOT NULL,
        received_at    timestamptz  NOT NULL DEFAULT now(),
        processed_at   timestamptz,
        -- chave primária composta: a mesma mensagem não entra duas vezes pro mesmo consumidor
        PRIMARY KEY (consumer_name, message_id)
      );
    `);

    this.addSql(`
      CREATE TABLE outbox_messages (
        id               uuid         PRIMARY KEY,   -- = eventId (o consumidor usa pra deduplicar)
        aggregate_id     text         NOT NULL,      -- ex.: walletId
        event_type       text         NOT NULL,      -- ex.: 'WalletBalanceChanged'
        payload          jsonb        NOT NULL,      -- o envelope do evento em JSON
        occurred_at      timestamptz  NOT NULL,
        attempts         integer      NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at  timestamptz  NOT NULL DEFAULT now(),  -- backoff: só tenta de novo depois disso
        published_at     timestamptz                 -- NULL = ainda não publicado
      );
    `);

    this.addSql(`
      CREATE INDEX outbox_pending_idx
        ON outbox_messages (next_attempt_at)
        WHERE published_at IS NULL;
    `);
  }

   override async down(): Promise<void> {
    this.addSql(`DROP TABLE IF EXISTS outbox_messages;`);
    this.addSql(`DROP TABLE IF EXISTS inbox_messages;`);
    this.addSql(`DROP TABLE IF EXISTS wallet_ledger_entries;`);
    this.addSql(`DROP FUNCTION IF EXISTS ledger_forbid_mutation();`);
    this.addSql(`DROP TABLE IF EXISTS wager_transactions;`);
    this.addSql(`DROP FUNCTION IF EXISTS wager_tx_forbid_terminal_change();`);
    this.addSql(`DROP TABLE IF EXISTS wallets;`);
  }
}