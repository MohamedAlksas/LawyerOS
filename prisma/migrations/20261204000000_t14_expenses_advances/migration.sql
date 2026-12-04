-- T14: Reimbursable matter expenses and client advances (ADR 0004 compliant: no OFFICE_EXPENSE)

CREATE TYPE "ExpenseFunding" AS ENUM ('LAWYER', 'CLIENT_ADVANCE');

CREATE TYPE "ExpenseCategory" AS ENUM (
    'COURT_FEES',
    'BAILIFF_FEES',
    'EXPERT_FEES',
    'PHOTOCOPY_PRINTING',
    'CERTIFICATES_EXTRACTS',
    'TRANSPORTATION',
    'PUBLICATION_FEES',
    'TRANSLATION_FEES',
    'OTHER_MATTER_EXPENSE'
);

CREATE TABLE "expense" (
    "id" TEXT NOT NULL,
    "expense_group_id" TEXT NOT NULL,
    "matter_id" TEXT NOT NULL,
    "proceeding_id" TEXT,
    "client_matter_party_id" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" "ExpenseCategory" NOT NULL,
    "expense_date" DATE NOT NULL,
    "amount_piastres" BIGINT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'EGP',
    "funding" "ExpenseFunding" NOT NULL,
    "reimbursable" BOOLEAN NOT NULL,
    "evidence_document_id" TEXT,
    "transaction_id" TEXT NOT NULL,
    "ledger_line_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_id" TEXT NOT NULL,

    CONSTRAINT "expense_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "expense_amount_positive_chk" CHECK ("amount_piastres" > 0),
    CONSTRAINT "expense_currency_egp_chk" CHECK ("currency" = 'EGP'),
    CONSTRAINT "expense_funding_reimbursable_chk" CHECK (
        ("funding" = 'LAWYER'::"ExpenseFunding" AND "reimbursable" = true)
        OR ("funding" = 'CLIENT_ADVANCE'::"ExpenseFunding" AND "reimbursable" = false)
    ),
    CONSTRAINT "expense_description_nonempty_chk" CHECK (btrim("description") <> ''),
    CONSTRAINT "expense_created_by_nonempty_chk" CHECK (btrim("created_by_id") <> '')
);

CREATE TABLE "advance_application" (
    "id" TEXT NOT NULL,
    "advance_source_credit_line_id" TEXT NOT NULL,
    "advance_debit_line_id" TEXT NOT NULL,
    "target_line_id" TEXT NOT NULL,
    "amount_piastres" BIGINT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'EGP',
    "reversal_of_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_id" TEXT NOT NULL,

    CONSTRAINT "advance_application_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "advance_application_amount_positive_chk" CHECK ("amount_piastres" > 0),
    CONSTRAINT "advance_application_currency_egp_chk" CHECK ("currency" = 'EGP'),
    CONSTRAINT "advance_application_created_by_nonempty_chk" CHECK (btrim("created_by_id") <> ''),
    CONSTRAINT "advance_application_distinct_lines_chk" CHECK (
        "advance_source_credit_line_id" <> "advance_debit_line_id"
        AND "advance_source_credit_line_id" <> "target_line_id"
        AND "advance_debit_line_id" <> "target_line_id"
    )
);

CREATE UNIQUE INDEX "expense_ledger_line_id_key" ON "expense"("ledger_line_id");
CREATE UNIQUE INDEX "expense_expense_group_id_funding_key" ON "expense"("expense_group_id", "funding");
CREATE INDEX "expense_matter_id_expense_date_idx" ON "expense"("matter_id", "expense_date");
CREATE INDEX "expense_matter_id_client_matter_party_id_idx" ON "expense"("matter_id", "client_matter_party_id");
CREATE INDEX "expense_client_matter_party_id_idx" ON "expense"("client_matter_party_id");
CREATE INDEX "expense_proceeding_id_idx" ON "expense"("proceeding_id");
CREATE INDEX "expense_evidence_document_id_idx" ON "expense"("evidence_document_id");
CREATE INDEX "expense_transaction_id_idx" ON "expense"("transaction_id");

CREATE UNIQUE INDEX "advance_application_reversal_of_id_key" ON "advance_application"("reversal_of_id");
CREATE INDEX "advance_application_advance_source_credit_line_id_idx" ON "advance_application"("advance_source_credit_line_id");
CREATE INDEX "advance_application_advance_debit_line_id_idx" ON "advance_application"("advance_debit_line_id");
CREATE INDEX "advance_application_target_line_id_idx" ON "advance_application"("target_line_id");

ALTER TABLE "expense" ADD CONSTRAINT "expense_matter_id_fkey"
    FOREIGN KEY ("matter_id") REFERENCES "matter"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "expense" ADD CONSTRAINT "expense_proceeding_id_fkey"
    FOREIGN KEY ("proceeding_id") REFERENCES "proceeding"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "expense" ADD CONSTRAINT "expense_client_matter_party_id_fkey"
    FOREIGN KEY ("client_matter_party_id") REFERENCES "matter_party"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "expense" ADD CONSTRAINT "expense_evidence_document_id_fkey"
    FOREIGN KEY ("evidence_document_id") REFERENCES "document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "expense" ADD CONSTRAINT "expense_transaction_id_fkey"
    FOREIGN KEY ("transaction_id") REFERENCES "money_transaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "expense" ADD CONSTRAINT "expense_ledger_line_id_fkey"
    FOREIGN KEY ("ledger_line_id") REFERENCES "money_line"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "advance_application" ADD CONSTRAINT "advance_application_advance_source_credit_line_id_fkey"
    FOREIGN KEY ("advance_source_credit_line_id") REFERENCES "money_line"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "advance_application" ADD CONSTRAINT "advance_application_advance_debit_line_id_fkey"
    FOREIGN KEY ("advance_debit_line_id") REFERENCES "money_line"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "advance_application" ADD CONSTRAINT "advance_application_target_line_id_fkey"
    FOREIGN KEY ("target_line_id") REFERENCES "money_line"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "advance_application" ADD CONSTRAINT "advance_application_reversal_of_id_fkey"
    FOREIGN KEY ("reversal_of_id") REFERENCES "advance_application"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Immutability triggers on expense and advance_application
CREATE OR REPLACE FUNCTION public.trg_expense_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    RAISE EXCEPTION 'expense records are immutable and cannot be updated, deleted, or truncated';
END;
$$;

CREATE TRIGGER trg_expense_immutable
    BEFORE UPDATE OR DELETE ON public."expense"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_expense_immutable();

CREATE TRIGGER trg_expense_no_truncate
    BEFORE TRUNCATE ON public."expense"
    FOR EACH STATEMENT
    EXECUTE FUNCTION public.trg_expense_immutable();

CREATE OR REPLACE FUNCTION public.trg_advance_application_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    RAISE EXCEPTION 'advance_application records are immutable and cannot be updated, deleted, or truncated';
END;
$$;

CREATE TRIGGER trg_advance_application_immutable
    BEFORE UPDATE OR DELETE ON public."advance_application"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_advance_application_immutable();

CREATE TRIGGER trg_advance_application_no_truncate
    BEFORE TRUNCATE ON public."advance_application"
    FOR EACH STATEMENT
    EXECUTE FUNCTION public.trg_advance_application_immutable();

-- Expense row integrity
CREATE OR REPLACE FUNCTION public.trg_expense_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_mp RECORD;
    v_proc RECORD;
    v_doc RECORD;
    v_tx RECORD;
    v_line RECORD;
BEGIN
    SELECT "id", "matterId", "role"
    INTO v_mp
    FROM public."matter_party"
    WHERE "id" = NEW."client_matter_party_id";

    IF NOT FOUND OR v_mp."matterId" <> NEW."matter_id" OR v_mp."role" <> 'CLIENT'::"MatterPartyRole" THEN
        RAISE EXCEPTION 'expense client_matter_party_id (%) must be a CLIENT on matter (%)',
            NEW."client_matter_party_id", NEW."matter_id";
    END IF;

    IF NEW."proceeding_id" IS NOT NULL THEN
        SELECT "id", "matterId"
        INTO v_proc
        FROM public."proceeding"
        WHERE "id" = NEW."proceeding_id";

        IF NOT FOUND OR v_proc."matterId" <> NEW."matter_id" THEN
            RAISE EXCEPTION 'expense proceeding_id (%) must belong to matter (%)',
                NEW."proceeding_id", NEW."matter_id";
        END IF;
    END IF;

    IF NEW."evidence_document_id" IS NOT NULL THEN
        SELECT d."id", d."matter_id", dv."upload_status"
        INTO v_doc
        FROM public."document" d
        LEFT JOIN public."document_version" dv ON dv."id" = d."current_version_id"
        WHERE d."id" = NEW."evidence_document_id";

        IF NOT FOUND OR v_doc."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
            RAISE EXCEPTION 'expense evidence_document_id (%) must belong to matter (%)',
                NEW."evidence_document_id", NEW."matter_id";
        END IF;

        IF v_doc."upload_status" IS DISTINCT FROM 'READY'::"DocumentVersionUploadStatus" THEN
            RAISE EXCEPTION 'expense evidence_document_id (%) current version must be READY',
                NEW."evidence_document_id";
        END IF;
    END IF;

    SELECT "id", "kind", "status", "matter_id"
    INTO v_tx
    FROM public."money_transaction"
    WHERE "id" = NEW."transaction_id";

    IF NOT FOUND OR v_tx."status" <> 'POSTED'::"MoneyTransactionStatus" THEN
        RAISE EXCEPTION 'expense transaction_id (%) must be POSTED', NEW."transaction_id";
    END IF;

    IF v_tx."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
        RAISE EXCEPTION 'expense transaction_id (%) matter mismatch', NEW."transaction_id";
    END IF;

    IF v_tx."kind" NOT IN ('REIMBURSABLE_EXPENSE'::"MoneyTransactionKind", 'ADVANCE_SPEND'::"MoneyTransactionKind") THEN
        RAISE EXCEPTION 'expense transaction_id (%) has invalid kind (%)', NEW."transaction_id", v_tx."kind";
    END IF;

    SELECT ml."id", ml."transaction_id", ml."side", ml."amount_piastres", ml."matter_id",
           ml."client_matter_party_id", ma."type" AS account_type
    INTO v_line
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    WHERE ml."id" = NEW."ledger_line_id";

    IF NOT FOUND OR v_line."transaction_id" <> NEW."transaction_id" THEN
        RAISE EXCEPTION 'expense ledger_line_id (%) must belong to transaction (%)',
            NEW."ledger_line_id", NEW."transaction_id";
    END IF;

    IF v_line."matter_id" IS DISTINCT FROM NEW."matter_id"
       OR v_line."client_matter_party_id" IS DISTINCT FROM NEW."client_matter_party_id"
       OR v_line."amount_piastres" <> NEW."amount_piastres"
       OR v_line."side" <> 'DEBIT'::"MoneyLineSide" THEN
        RAISE EXCEPTION 'expense ledger_line_id (%) dimensions or amount mismatch', NEW."ledger_line_id";
    END IF;

    IF NEW."funding" = 'LAWYER'::"ExpenseFunding" THEN
        IF v_line."account_type" <> 'EXPENSE_RECEIVABLE'::"MoneyAccountType"
           OR v_tx."kind" <> 'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind" THEN
            RAISE EXCEPTION 'LAWYER expense must link to EXPENSE_RECEIVABLE DEBIT on REIMBURSABLE_EXPENSE';
        END IF;
    ELSE
        IF v_line."account_type" <> 'CLIENT_ADVANCE'::"MoneyAccountType" THEN
            RAISE EXCEPTION 'CLIENT_ADVANCE expense must link to CLIENT_ADVANCE DEBIT';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_expense_integrity
    BEFORE INSERT ON public."expense"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_expense_integrity();

-- Expense group integrity (deferred so both parts of mixed funding are visible)
CREATE OR REPLACE FUNCTION public.trg_expense_group_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_cnt INTEGER;
    v_distinct_tx INTEGER;
    v_distinct_scope INTEGER;
    v_tx_kind "MoneyTransactionKind";
BEGIN
    SELECT COUNT(*),
           COUNT(DISTINCT ("transaction_id")),
           COUNT(DISTINCT ("matter_id", "client_matter_party_id", "expense_date", "category", COALESCE("evidence_document_id", '')))
    INTO v_cnt, v_distinct_tx, v_distinct_scope
    FROM public."expense"
    WHERE "expense_group_id" = NEW."expense_group_id";

    IF v_cnt > 2 OR v_distinct_tx <> 1 OR v_distinct_scope <> 1 THEN
        RAISE EXCEPTION 'expense_group_id (%) parts must share matter, client, transaction, date, category, and evidence',
            NEW."expense_group_id";
    END IF;

    IF v_cnt = 2 THEN
        SELECT "kind" INTO v_tx_kind
        FROM public."money_transaction"
        WHERE "id" = NEW."transaction_id";

        IF v_tx_kind <> 'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind" THEN
            RAISE EXCEPTION 'Mixed expense_group_id (%) requires REIMBURSABLE_EXPENSE transaction',
                NEW."expense_group_id";
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_expense_group_integrity
    AFTER INSERT ON public."expense"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_expense_group_integrity();

-- AdvanceApplication integrity
CREATE OR REPLACE FUNCTION public.trg_advance_application_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_src RECORD;
    v_deb RECORD;
    v_tgt RECORD;
BEGIN
    SELECT ml."id", ml."side", ml."matter_id", ml."client_matter_party_id",
           ma."type" AS account_type, mt."status" AS tx_status, mt."kind" AS tx_kind
    INTO v_src
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."id" = NEW."advance_source_credit_line_id";

    IF NOT FOUND
       OR v_src."tx_status" <> 'POSTED'::"MoneyTransactionStatus"
       OR v_src."account_type" <> 'CLIENT_ADVANCE'::"MoneyAccountType"
       OR v_src."side" <> 'CREDIT'::"MoneyLineSide" THEN
        RAISE EXCEPTION 'advance_source_credit_line_id (%) must be a POSTED CLIENT_ADVANCE CREDIT line',
            NEW."advance_source_credit_line_id";
    END IF;

    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id",
           ma."type" AS account_type, mt."status" AS tx_status, mt."kind" AS tx_kind
    INTO v_deb
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."id" = NEW."advance_debit_line_id";

    IF NOT FOUND
       OR v_deb."tx_status" <> 'POSTED'::"MoneyTransactionStatus"
       OR v_deb."account_type" <> 'CLIENT_ADVANCE'::"MoneyAccountType"
       OR v_deb."side" <> 'DEBIT'::"MoneyLineSide"
       OR v_deb."tx_kind" NOT IN (
           'ADVANCE_SPEND'::"MoneyTransactionKind",
           'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind",
           'ADVANCE_TO_FEE'::"MoneyTransactionKind"
       ) THEN
        RAISE EXCEPTION 'advance_debit_line_id (%) must be a POSTED CLIENT_ADVANCE DEBIT line on ADVANCE_SPEND/REIMBURSABLE_EXPENSE/ADVANCE_TO_FEE',
            NEW."advance_debit_line_id";
    END IF;

    IF v_deb."matter_id" IS DISTINCT FROM v_src."matter_id"
       OR v_deb."client_matter_party_id" IS DISTINCT FROM v_src."client_matter_party_id" THEN
        RAISE EXCEPTION 'advance_application source and debit lines must belong to the same client and matter';
    END IF;

    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id",
           ma."type" AS account_type
    INTO v_tgt
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    WHERE ml."id" = NEW."target_line_id";

    IF NOT FOUND OR v_tgt."transaction_id" <> v_deb."transaction_id" THEN
        RAISE EXCEPTION 'advance_application target_line_id (%) must belong to the same transaction as advance_debit_line_id',
            NEW."target_line_id";
    END IF;

    IF v_deb."tx_kind" = 'ADVANCE_TO_FEE'::"MoneyTransactionKind" THEN
        IF v_tgt."account_type" <> 'FEE_RECEIVABLE'::"MoneyAccountType"
           OR v_tgt."side" <> 'CREDIT'::"MoneyLineSide"
           OR v_tgt."matter_id" IS DISTINCT FROM v_deb."matter_id"
           OR v_tgt."client_matter_party_id" IS DISTINCT FROM v_deb."client_matter_party_id" THEN
            RAISE EXCEPTION 'ADVANCE_TO_FEE target_line_id (%) must be a matching FEE_RECEIVABLE CREDIT line',
                NEW."target_line_id";
        END IF;
    ELSE
        IF v_tgt."account_type" <> 'CASH_CLEARING'::"MoneyAccountType"
           OR v_tgt."side" <> 'CREDIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'Advance spend target_line_id (%) must be a CASH_CLEARING CREDIT line',
                NEW."target_line_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_advance_application_integrity
    BEFORE INSERT ON public."advance_application"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_advance_application_integrity();

-- AdvanceApplication bounds (deferred)
CREATE OR REPLACE FUNCTION public.trg_advance_application_bounds()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_src_amount BIGINT;
    v_src_used BIGINT;
    v_deb_amount BIGINT;
    v_deb_used BIGINT;
BEGIN
    SELECT "amount_piastres" INTO v_src_amount
    FROM public."money_line"
    WHERE "id" = NEW."advance_source_credit_line_id"
    FOR UPDATE;

    SELECT COALESCE(SUM("amount_piastres"), 0) INTO v_src_used
    FROM public."advance_application"
    WHERE "advance_source_credit_line_id" = NEW."advance_source_credit_line_id"
      AND "reversal_of_id" IS NULL;

    IF v_src_used > v_src_amount THEN
        RAISE EXCEPTION 'advance_source_credit_line_id (%) over-applied (% > %)',
            NEW."advance_source_credit_line_id", v_src_used, v_src_amount;
    END IF;

    SELECT "amount_piastres" INTO v_deb_amount
    FROM public."money_line"
    WHERE "id" = NEW."advance_debit_line_id"
    FOR UPDATE;

    SELECT COALESCE(SUM("amount_piastres"), 0) INTO v_deb_used
    FROM public."advance_application"
    WHERE "advance_debit_line_id" = NEW."advance_debit_line_id"
      AND "reversal_of_id" IS NULL;

    IF v_deb_used > v_deb_amount THEN
        RAISE EXCEPTION 'advance_debit_line_id (%) over-applied (% > %)',
            NEW."advance_debit_line_id", v_deb_used, v_deb_amount;
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_advance_application_bounds
    AFTER INSERT ON public."advance_application"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_advance_application_bounds();

-- Enforce non-negative CLIENT_ADVANCE balance at commit time
CREATE OR REPLACE FUNCTION public.trg_client_advance_non_negative()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_acct_type "MoneyAccountType";
    v_balance BIGINT;
BEGIN
    SELECT "type" INTO v_acct_type
    FROM public."money_account"
    WHERE "id" = NEW."account_id"
    FOR UPDATE;

    IF v_acct_type = 'CLIENT_ADVANCE'::"MoneyAccountType" THEN
        SELECT (
            COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
            COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
        )
        INTO v_balance
        FROM public."money_line" ml
        JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
        WHERE ml."account_id" = NEW."account_id"
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus";

        IF v_balance < 0 THEN
            RAISE EXCEPTION 'CLIENT_ADVANCE account (%) cannot become negative (%)',
                NEW."account_id", v_balance;
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_client_advance_non_negative
    AFTER INSERT OR UPDATE ON public."money_line"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_client_advance_non_negative();

-- Update trg_matter_party_finance_immutable to also check expense
CREATE OR REPLACE FUNCTION public.trg_matter_party_finance_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF NEW."matterId" IS DISTINCT FROM OLD."matterId"
       OR NEW."role" IS DISTINCT FROM OLD."role"
       OR NEW."partyId" IS DISTINCT FROM OLD."partyId" THEN
        IF EXISTS (SELECT 1 FROM public."money_account" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."money_line" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_agreement" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_charge" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."expense" WHERE "client_matter_party_id" = OLD."id") THEN
            RAISE EXCEPTION 'Cannot modify matterId, role, or partyId of matter_party (%) while referenced by financial records', OLD."id";
        END IF;
    END IF;
    RETURN NULL;
END;
$$;