-- Forward SQL hardening migration for T14/T13 audit findings:
-- 1. Fix deterministic deadlock in trg_client_advance_non_negative on global CASH_CLEARING & cover DRAFT -> POSTED transitions.
-- 2. Fix advance_application reversal_of_id netting, source kind restrictions, self-reversal guard, and deterministic locking.
-- 3. Harden trg_expense_integrity and trg_expense_group_integrity (FOR SHARE, archived/scan checks, group parity & sum).
-- 4. Switch trg_money_allocation_bounds from FOR UPDATE to FOR NO KEY UPDATE.
-- 5. Harden pre-T15 REFUND/REVERSAL/ADVANCE_TO_FEE constraints & trg_fee_agreement_integrity document scope.

-- 1a. Extract trg_assert_tx_client_advances_non_negative(p_tx_id) and invoke from both triggers
CREATE OR REPLACE FUNCTION public.trg_assert_tx_client_advances_non_negative(p_tx_id TEXT)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_status "MoneyTransactionStatus";
    v_acct RECORD;
    v_balance BIGINT;
BEGIN
    SELECT "status"
    INTO v_status
    FROM public."money_transaction"
    WHERE "id" = p_tx_id;

    IF NOT FOUND OR v_status <> 'POSTED'::"MoneyTransactionStatus" THEN
        RETURN;
    END IF;

    FOR v_acct IN
        SELECT DISTINCT ma."id"
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        WHERE ml."transaction_id" = p_tx_id
          AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
        ORDER BY ma."id" ASC
    LOOP
        PERFORM 1
        FROM public."money_account"
        WHERE "id" = v_acct."id"
        FOR NO KEY UPDATE;

        SELECT (
            COALESCE(SUM(CASE WHEN ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0) -
            COALESCE(SUM(CASE WHEN ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)
        )
        INTO v_balance
        FROM public."money_line" ml
        JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
        WHERE ml."account_id" = v_acct."id"
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus";

        IF v_balance < 0 THEN
            RAISE EXCEPTION 'CLIENT_ADVANCE account (%) cannot become negative (%)',
                v_acct."id", v_balance;
        END IF;
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_client_advance_non_negative()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_acct_type "MoneyAccountType";
BEGIN
    SELECT "type" INTO v_acct_type
    FROM public."money_account"
    WHERE "id" = NEW."account_id";

    IF v_acct_type IS DISTINCT FROM 'CLIENT_ADVANCE'::"MoneyAccountType" THEN
        RETURN NULL;
    END IF;

    PERFORM public.trg_assert_tx_client_advances_non_negative(NEW."transaction_id");

    RETURN NULL;
END;
$$;

-- 1b. Companion deferred trigger on money_transaction for DRAFT -> POSTED transitions
CREATE OR REPLACE FUNCTION public.trg_money_transaction_client_advance_non_negative()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF NEW."status" <> 'POSTED'::"MoneyTransactionStatus" THEN
        RETURN NULL;
    END IF;

    PERFORM public.trg_assert_tx_client_advances_non_negative(NEW."id");

    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_money_transaction_client_advance_non_negative ON public."money_transaction";

CREATE CONSTRAINT TRIGGER trg_money_transaction_client_advance_non_negative
    AFTER INSERT OR UPDATE OF "status" ON public."money_transaction"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_money_transaction_client_advance_non_negative();

-- 2a. Self-reversal check & reversal_transaction_id on advance_application
ALTER TABLE public."advance_application"
    ADD COLUMN "reversal_transaction_id" TEXT,
    ADD CONSTRAINT "advance_application_not_self_reversal_check"
        CHECK ("reversal_of_id" IS DISTINCT FROM "id"),
    ADD CONSTRAINT "advance_application_reversal_transaction_id_fkey"
        FOREIGN KEY ("reversal_transaction_id") REFERENCES public."money_transaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    ADD CONSTRAINT "advance_application_reversal_tx_pair_check"
        CHECK (("reversal_of_id" IS NULL) = ("reversal_transaction_id" IS NULL));

CREATE INDEX "advance_application_reversal_transaction_id_idx"
    ON public."advance_application"("reversal_transaction_id");

-- 2b. Harden trg_advance_application_integrity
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
    v_rev RECORD;
    v_rev_tx RECORD;
BEGIN
    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id",
           ma."type" AS account_type, mt."status" AS tx_status, mt."kind" AS tx_kind
    INTO v_src
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."id" = NEW."advance_source_credit_line_id"
    FOR SHARE OF mt;

    IF NOT FOUND
       OR v_src."tx_status" <> 'POSTED'::"MoneyTransactionStatus"
       OR v_src."account_type" <> 'CLIENT_ADVANCE'::"MoneyAccountType"
       OR v_src."side" <> 'CREDIT'::"MoneyLineSide"
       OR v_src."tx_kind" NOT IN (
           'ADVANCE_RECEIPT'::"MoneyTransactionKind",
           'MIXED_RECEIPT'::"MoneyTransactionKind",
           'OPENING_BALANCE'::"MoneyTransactionKind"
       ) THEN
        RAISE EXCEPTION 'advance_source_credit_line_id (%) must be a POSTED CLIENT_ADVANCE CREDIT line from ADVANCE_RECEIPT/MIXED_RECEIPT/OPENING_BALANCE',
            NEW."advance_source_credit_line_id";
    END IF;

    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id",
           ma."type" AS account_type, mt."status" AS tx_status, mt."kind" AS tx_kind
    INTO v_deb
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."id" = NEW."advance_debit_line_id"
    FOR SHARE OF mt;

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

    IF v_src."transaction_id" = v_deb."transaction_id" THEN
        RAISE EXCEPTION 'advance_application source and debit lines cannot belong to the same transaction';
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

    IF NEW."reversal_of_id" IS NOT NULL THEN
        SELECT "id", "advance_source_credit_line_id", "advance_debit_line_id",
               "target_line_id", "amount_piastres", "reversal_of_id"
        INTO v_rev
        FROM public."advance_application"
        WHERE "id" = NEW."reversal_of_id"
        FOR SHARE;

        IF NOT FOUND OR v_rev."reversal_of_id" IS NOT NULL THEN
            RAISE EXCEPTION 'advance_application reversal_of_id (%) must reference an original non-reversal application',
                NEW."reversal_of_id";
        END IF;

        IF v_rev."advance_source_credit_line_id" <> NEW."advance_source_credit_line_id"
           OR v_rev."advance_debit_line_id" <> NEW."advance_debit_line_id"
           OR v_rev."target_line_id" <> NEW."target_line_id"
           OR v_rev."amount_piastres" <> NEW."amount_piastres" THEN
            RAISE EXCEPTION 'advance_application reversal (%) must match original application lines and amount',
                NEW."reversal_of_id";
        END IF;

        SELECT "id", "status", "kind", "reversal_of_id"
        INTO v_rev_tx
        FROM public."money_transaction"
        WHERE "id" = NEW."reversal_transaction_id"
        FOR SHARE;

        IF NOT FOUND
           OR v_rev_tx."status" <> 'POSTED'::"MoneyTransactionStatus"
           OR v_rev_tx."kind" <> 'REVERSAL'::"MoneyTransactionKind"
           OR v_rev_tx."reversal_of_id" IS DISTINCT FROM v_deb."transaction_id" THEN
            RAISE EXCEPTION 'advance_application reversal_transaction_id (%) must be a POSTED REVERSAL of debit transaction (%)',
                NEW."reversal_transaction_id", v_deb."transaction_id";
        END IF;
    ELSE
        IF EXISTS (
            SELECT 1 FROM public."money_transaction"
            WHERE "reversal_of_id" = v_src."transaction_id"
              AND "status" = 'POSTED'::"MoneyTransactionStatus"
        ) THEN
            RAISE EXCEPTION 'advance_application source transaction (%) already has a POSTED REVERSAL',
                v_src."transaction_id";
        END IF;

        IF EXISTS (
            SELECT 1 FROM public."money_transaction"
            WHERE "reversal_of_id" = v_deb."transaction_id"
              AND "status" = 'POSTED'::"MoneyTransactionStatus"
        ) THEN
            RAISE EXCEPTION 'advance_application debit transaction (%) already has a POSTED REVERSAL',
                v_deb."transaction_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

-- 2c. Harden trg_advance_application_bounds: deterministic FOR NO KEY UPDATE across all 3 lines + net reversal_of_id + refunded/reversed source lines
CREATE OR REPLACE FUNCTION public.trg_advance_application_bounds()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_line RECORD;
    v_src_amount BIGINT;
    v_src_used BIGINT;
    v_deb_amount BIGINT;
    v_deb_used BIGINT;
    v_tgt_amount BIGINT;
    v_tgt_used BIGINT;
BEGIN
    FOR v_line IN
        SELECT "id", "amount_piastres"
        FROM public."money_line"
        WHERE "id" IN (NEW."advance_source_credit_line_id", NEW."advance_debit_line_id", NEW."target_line_id")
        ORDER BY "id" ASC
        FOR NO KEY UPDATE
    LOOP
        IF v_line."id" = NEW."advance_source_credit_line_id" THEN
            v_src_amount := v_line."amount_piastres";
        END IF;
        IF v_line."id" = NEW."advance_debit_line_id" THEN
            v_deb_amount := v_line."amount_piastres";
        END IF;
        IF v_line."id" = NEW."target_line_id" THEN
            v_tgt_amount := v_line."amount_piastres";
        END IF;
    END LOOP;

    IF v_src_amount IS NULL THEN
        RAISE EXCEPTION 'advance_application references unknown advance_source_credit_line_id (%)',
            NEW."advance_source_credit_line_id";
    END IF;

    IF v_deb_amount IS NULL THEN
        RAISE EXCEPTION 'advance_application references unknown advance_debit_line_id (%)',
            NEW."advance_debit_line_id";
    END IF;

    IF v_tgt_amount IS NULL THEN
        RAISE EXCEPTION 'advance_application references unknown target_line_id (%)',
            NEW."target_line_id";
    END IF;

    SELECT (
        COALESCE((
            SELECT SUM(CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END)
            FROM public."advance_application"
            WHERE "advance_source_credit_line_id" = NEW."advance_source_credit_line_id"
        ), 0)
        +
        COALESCE((
            SELECT SUM(ml."amount_piastres")
            FROM public."money_line" ml
            JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
            WHERE ml."original_line_id" = NEW."advance_source_credit_line_id"
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
              AND mt."kind" IN ('REFUND'::"MoneyTransactionKind", 'REVERSAL'::"MoneyTransactionKind")
        ), 0)
    )::BIGINT
    INTO v_src_used;

    IF v_src_used < 0 OR v_src_used > v_src_amount THEN
        RAISE EXCEPTION 'advance_source_credit_line_id (%) net applied (%) out of bounds [0, %]',
            NEW."advance_source_credit_line_id", v_src_used, v_src_amount;
    END IF;

    SELECT COALESCE(SUM(
        CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END
    ), 0)::BIGINT
    INTO v_deb_used
    FROM public."advance_application"
    WHERE "advance_debit_line_id" = NEW."advance_debit_line_id";

    IF v_deb_used < 0 OR v_deb_used > v_deb_amount THEN
        RAISE EXCEPTION 'advance_debit_line_id (%) net applied (%) out of bounds [0, %]',
            NEW."advance_debit_line_id", v_deb_used, v_deb_amount;
    END IF;

    SELECT COALESCE(SUM(
        CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END
    ), 0)::BIGINT
    INTO v_tgt_used
    FROM public."advance_application"
    WHERE "target_line_id" = NEW."target_line_id";

    IF v_tgt_used < 0 OR v_tgt_used > v_tgt_amount THEN
        RAISE EXCEPTION 'target_line_id (%) net applied (%) out of bounds [0, %]',
            NEW."target_line_id", v_tgt_used, v_tgt_amount;
    END IF;

    RETURN NULL;
END;
$$;

-- 3. Harden trg_expense_integrity and trg_expense_group_integrity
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
    WHERE "id" = NEW."client_matter_party_id"
    FOR SHARE;

    IF NOT FOUND OR v_mp."matterId" <> NEW."matter_id" OR v_mp."role" <> 'CLIENT'::"MatterPartyRole" THEN
        RAISE EXCEPTION 'expense client_matter_party_id (%) must be a CLIENT on matter (%)',
            NEW."client_matter_party_id", NEW."matter_id";
    END IF;

    IF NEW."proceeding_id" IS NOT NULL THEN
        SELECT "id", "matterId", "archivedAt"
        INTO v_proc
        FROM public."proceeding"
        WHERE "id" = NEW."proceeding_id"
        FOR SHARE;

        IF NOT FOUND OR v_proc."matterId" <> NEW."matter_id" THEN
            RAISE EXCEPTION 'expense proceeding_id (%) must belong to matter (%)',
                NEW."proceeding_id", NEW."matter_id";
        END IF;

        IF v_proc."archivedAt" IS NOT NULL THEN
            RAISE EXCEPTION 'expense proceeding_id (%) cannot be archived', NEW."proceeding_id";
        END IF;
    END IF;

    IF NEW."evidence_document_id" IS NOT NULL THEN
        SELECT d."id", d."matter_id", d."archived_at", dv."upload_status", dv."scan_status"
        INTO v_doc
        FROM public."document" d
        LEFT JOIN public."document_version" dv ON dv."id" = d."current_version_id"
        WHERE d."id" = NEW."evidence_document_id"
        FOR SHARE OF d;

        IF NOT FOUND OR v_doc."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
            RAISE EXCEPTION 'expense evidence_document_id (%) must belong to matter (%)',
                NEW."evidence_document_id", NEW."matter_id";
        END IF;

        IF v_doc."archived_at" IS NOT NULL THEN
            RAISE EXCEPTION 'expense evidence_document_id (%) cannot be archived', NEW."evidence_document_id";
        END IF;

        IF v_doc."upload_status" IS DISTINCT FROM 'READY'::"DocumentVersionUploadStatus"
           OR v_doc."scan_status" IS NULL
           OR v_doc."scan_status" NOT IN ('NOT_SCANNED_POLICY'::"DocumentScanStatus", 'CLEAN'::"DocumentScanStatus") THEN
            RAISE EXCEPTION 'expense evidence_document_id (%) current version must be READY and clean',
                NEW."evidence_document_id";
        END IF;
    END IF;

    SELECT "id", "kind", "status", "matter_id"
    INTO v_tx
    FROM public."money_transaction"
    WHERE "id" = NEW."transaction_id"
    FOR SHARE;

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
    v_lawyer_cnt INTEGER;
    v_tx_cnt INTEGER;
    v_tx_groups INTEGER;
    v_tx_sum BIGINT;
    v_tx RECORD;
BEGIN
    SELECT COUNT(*),
           COUNT(DISTINCT ("transaction_id")),
           COUNT(DISTINCT ("matter_id", "client_matter_party_id", COALESCE("proceeding_id", ''), "expense_date", "category", "description", COALESCE("evidence_document_id", ''))),
           COUNT(*) FILTER (WHERE "funding" = 'LAWYER'::"ExpenseFunding")
    INTO v_cnt, v_distinct_tx, v_distinct_scope, v_lawyer_cnt
    FROM public."expense"
    WHERE "expense_group_id" = NEW."expense_group_id";

    IF v_cnt > 2 OR v_distinct_tx <> 1 OR v_distinct_scope <> 1 THEN
        RAISE EXCEPTION 'expense_group_id (%) parts must share matter, client, proceeding, transaction, date, category, description, and evidence',
            NEW."expense_group_id";
    END IF;

    SELECT "kind", "total_amount_piastres"
    INTO v_tx
    FROM public."money_transaction"
    WHERE "id" = NEW."transaction_id"
    FOR SHARE;

    IF v_tx."kind" = 'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind" AND v_lawyer_cnt < 1 THEN
        RAISE EXCEPTION 'REIMBURSABLE_EXPENSE transaction (%) must include a LAWYER funded expense part',
            NEW."transaction_id";
    END IF;

    IF v_cnt = 2 AND v_tx."kind" <> 'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind" THEN
        RAISE EXCEPTION 'Mixed expense_group_id (%) requires REIMBURSABLE_EXPENSE transaction',
            NEW."expense_group_id";
    END IF;

    SELECT COUNT(*), COUNT(DISTINCT "expense_group_id"), COALESCE(SUM("amount_piastres"), 0)::BIGINT
    INTO v_tx_cnt, v_tx_groups, v_tx_sum
    FROM public."expense"
    WHERE "transaction_id" = NEW."transaction_id";

    IF v_tx_cnt > 0 AND (v_tx_groups <> 1 OR v_tx_sum <> v_tx."total_amount_piastres") THEN
        RAISE EXCEPTION 'expense rows for transaction (%) must form one group summing to total_amount_piastres (%)',
            NEW."transaction_id", v_tx."total_amount_piastres";
    END IF;

    RETURN NULL;
END;
$$;

-- 4. Switch trg_money_allocation_bounds from FOR UPDATE to FOR NO KEY UPDATE
CREATE OR REPLACE FUNCTION public.trg_money_allocation_bounds()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_line RECORD;
    v_recv_amount BIGINT;
    v_settle_amount BIGINT;
    v_recv_net BIGINT;
    v_settle_net BIGINT;
BEGIN
    FOR v_line IN
        SELECT "id", "amount_piastres"
        FROM public."money_line"
        WHERE "id" IN (NEW."receivable_line_id", NEW."settlement_line_id")
        ORDER BY "id" ASC
        FOR NO KEY UPDATE
    LOOP
        IF v_line."id" = NEW."receivable_line_id" THEN
            v_recv_amount := v_line."amount_piastres";
        END IF;
        IF v_line."id" = NEW."settlement_line_id" THEN
            v_settle_amount := v_line."amount_piastres";
        END IF;
    END LOOP;

    IF v_recv_amount IS NULL THEN
        RAISE EXCEPTION 'money_allocation references unknown receivable_line_id (%)', NEW."receivable_line_id";
    END IF;

    IF v_settle_amount IS NULL THEN
        RAISE EXCEPTION 'money_allocation references unknown settlement_line_id (%)', NEW."settlement_line_id";
    END IF;

    SELECT COALESCE(SUM(
        CASE WHEN "action" = 'APPLY'::"MoneyAllocationAction" THEN "amount_piastres"
             ELSE -"amount_piastres"
        END
    ), 0)::BIGINT
    INTO v_recv_net
    FROM public."money_allocation"
    WHERE "receivable_line_id" = NEW."receivable_line_id";

    IF v_recv_net < 0 OR v_recv_net > v_recv_amount THEN
        RAISE EXCEPTION 'Net allocation (%) for receivable_line_id (%) is out of bounds [0, %]',
            v_recv_net, NEW."receivable_line_id", v_recv_amount;
    END IF;

    SELECT COALESCE(SUM(
        CASE WHEN "action" = 'APPLY'::"MoneyAllocationAction" THEN "amount_piastres"
             ELSE -"amount_piastres"
        END
    ), 0)::BIGINT
    INTO v_settle_net
    FROM public."money_allocation"
    WHERE "settlement_line_id" = NEW."settlement_line_id";

    IF v_settle_net < 0 OR v_settle_net > v_settle_amount THEN
        RAISE EXCEPTION 'Net allocation (%) for settlement_line_id (%) is out of bounds [0, %]',
            v_settle_net, NEW."settlement_line_id", v_settle_amount;
    END IF;

    RETURN NULL;
END;
$$;

-- 5. Pre-T15 DB guards & trg_fee_agreement_integrity document scope
ALTER TABLE public."money_transaction"
    DROP CONSTRAINT IF EXISTS "money_transaction_refund_kind_check",
    ADD CONSTRAINT "money_transaction_refund_kind_check"
        CHECK (("kind" = 'REFUND'::"MoneyTransactionKind") = ("refund_of_id" IS NOT NULL)),
    DROP CONSTRAINT IF EXISTS "money_transaction_reversal_reason_check",
    ADD CONSTRAINT "money_transaction_reversal_reason_check"
        CHECK (
            "kind" NOT IN (
                'REVERSAL'::"MoneyTransactionKind",
                'REFUND'::"MoneyTransactionKind",
                'ADVANCE_TO_FEE'::"MoneyTransactionKind"
            )
            OR ("reason" IS NOT NULL AND btrim("reason") <> '')
        );

CREATE OR REPLACE FUNCTION public.trg_money_transaction_reversal_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_orig RECORD;
    v_refunded_sum BIGINT;
BEGIN
    IF NEW."reversal_of_id" IS NOT NULL THEN
        SELECT "kind", "status", "matter_id", "total_amount_piastres"
        INTO v_orig
        FROM public."money_transaction"
        WHERE "id" = NEW."reversal_of_id"
        FOR NO KEY UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_transaction reversal_of_id (%) does not exist', NEW."reversal_of_id";
        END IF;

        IF v_orig."kind" = 'REVERSAL'::"MoneyTransactionKind" THEN
            RAISE EXCEPTION 'Cannot reverse a REVERSAL money_transaction (reversal_of_id=%)', NEW."reversal_of_id";
        END IF;

        IF v_orig."status" <> 'POSTED'::"MoneyTransactionStatus" THEN
            RAISE EXCEPTION 'Cannot reverse a non-POSTED money_transaction (reversal_of_id=%, status=%)',
                NEW."reversal_of_id", v_orig."status";
        END IF;

        IF v_orig."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
            RAISE EXCEPTION 'Reversal money_transaction matter_id (%) must match original matter_id (%)',
                NEW."matter_id", v_orig."matter_id";
        END IF;

        IF v_orig."total_amount_piastres" <> NEW."total_amount_piastres" THEN
            RAISE EXCEPTION 'Reversal money_transaction total_amount_piastres (%) must match original total_amount_piastres (%)',
                NEW."total_amount_piastres", v_orig."total_amount_piastres";
        END IF;

        IF EXISTS (
            SELECT 1 FROM public."money_transaction" mt
            WHERE mt."refund_of_id" = NEW."reversal_of_id"
              AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
              AND mt."id" <> NEW."id"
              AND NOT EXISTS (
                  SELECT 1 FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = mt."id"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
        ) THEN
            RAISE EXCEPTION 'Cannot reverse money_transaction (%) that already has a REFUND', NEW."reversal_of_id";
        END IF;
    END IF;

    IF NEW."refund_of_id" IS NOT NULL THEN
        SELECT "kind", "status", "matter_id", "total_amount_piastres"
        INTO v_orig
        FROM public."money_transaction"
        WHERE "id" = NEW."refund_of_id"
        FOR NO KEY UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_transaction refund_of_id (%) does not exist', NEW."refund_of_id";
        END IF;

        IF v_orig."kind" NOT IN (
            'FEE_PAYMENT'::"MoneyTransactionKind",
            'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind",
            'ADVANCE_RECEIPT'::"MoneyTransactionKind",
            'MIXED_RECEIPT'::"MoneyTransactionKind",
            'OPENING_BALANCE'::"MoneyTransactionKind"
        ) THEN
            RAISE EXCEPTION 'Cannot refund a % money_transaction (refund_of_id=%)', v_orig."kind", NEW."refund_of_id";
        END IF;

        IF v_orig."kind" = 'OPENING_BALANCE'::"MoneyTransactionKind"
           AND NOT EXISTS (
               SELECT 1
               FROM public."money_line" ml
               JOIN public."money_account" ma ON ma."id" = ml."account_id"
               WHERE ml."transaction_id" = NEW."refund_of_id"
                 AND ml."side" = 'CREDIT'::"MoneyLineSide"
                 AND ma."type" IN (
                     'CLIENT_ADVANCE'::"MoneyAccountType",
                     'FEE_RECEIVABLE'::"MoneyAccountType",
                     'EXPENSE_RECEIVABLE'::"MoneyAccountType"
                 )
           ) THEN
            RAISE EXCEPTION 'Cannot refund OPENING_BALANCE money_transaction (%) without a CLIENT_ADVANCE or receivable CREDIT line',
                NEW."refund_of_id";
        END IF;

        IF v_orig."status" <> 'POSTED'::"MoneyTransactionStatus" THEN
            RAISE EXCEPTION 'Cannot refund a non-POSTED money_transaction (refund_of_id=%, status=%)',
                NEW."refund_of_id", v_orig."status";
        END IF;

        IF v_orig."matter_id" IS NOT NULL AND v_orig."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
            RAISE EXCEPTION 'Refund money_transaction matter_id (%) must match original matter_id (%)',
                NEW."matter_id", v_orig."matter_id";
        END IF;

        IF EXISTS (
            SELECT 1 FROM public."money_transaction"
            WHERE "reversal_of_id" = NEW."refund_of_id"
              AND "status" = 'POSTED'::"MoneyTransactionStatus"
              AND "id" <> NEW."id"
        ) THEN
            RAISE EXCEPTION 'Cannot refund money_transaction (%) that already has a REVERSAL', NEW."refund_of_id";
        END IF;

        IF NEW."total_amount_piastres" > v_orig."total_amount_piastres" THEN
            RAISE EXCEPTION 'Refund amount (%) exceeds original transaction amount (%) for refund_of_id (%)',
                NEW."total_amount_piastres", v_orig."total_amount_piastres", NEW."refund_of_id";
        END IF;

        SELECT COALESCE(SUM(mt."total_amount_piastres"), 0)::BIGINT
        INTO v_refunded_sum
        FROM public."money_transaction" mt
        WHERE mt."refund_of_id" = NEW."refund_of_id"
          AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
          AND mt."id" <> NEW."id"
          AND NOT EXISTS (
              SELECT 1 FROM public."money_transaction" rev
              WHERE rev."reversal_of_id" = mt."id"
                AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
          );

        IF NEW."status" = 'POSTED'::"MoneyTransactionStatus" THEN
            v_refunded_sum := v_refunded_sum + NEW."total_amount_piastres";
        END IF;

        IF v_refunded_sum > v_orig."total_amount_piastres" THEN
            RAISE EXCEPTION 'Cumulative refunds (%) exceed original transaction amount (%) for refund_of_id (%)',
                v_refunded_sum, v_orig."total_amount_piastres", NEW."refund_of_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_money_transaction_reversal_guard ON public."money_transaction";

CREATE TRIGGER trg_money_transaction_reversal_guard
    BEFORE INSERT OR UPDATE OF "reversal_of_id", "refund_of_id", "matter_id", "total_amount_piastres", "status", "kind" ON public."money_transaction"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_money_transaction_reversal_guard();

CREATE OR REPLACE FUNCTION public.trg_fee_agreement_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_doc_matter_id TEXT;
BEGIN
    PERFORM 1
    FROM public."matter_party"
    WHERE "id" = NEW."client_matter_party_id"
      AND "matterId" = NEW."matter_id"
      AND "role" = 'CLIENT'::"MatterPartyRole"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'fee_agreement client_matter_party_id (%) does not belong to a CLIENT on matter_id (%)',
            NEW."client_matter_party_id", NEW."matter_id";
    END IF;

    IF NEW."agreement_document_id" IS NOT NULL THEN
        SELECT "matter_id" INTO v_doc_matter_id
        FROM public."document"
        WHERE "id" = NEW."agreement_document_id"
        FOR SHARE;

        IF NOT FOUND OR v_doc_matter_id IS DISTINCT FROM NEW."matter_id" THEN
            RAISE EXCEPTION 'fee_agreement agreement_document_id (%) must belong to matter (%)',
                NEW."agreement_document_id", NEW."matter_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;


-- 6. [H2] BEFORE DELETE immutability guards on audit_event, matter_note_revision, and hearing_result
DROP TRIGGER IF EXISTS trg_audit_event_immutable ON public."audit_event";
CREATE TRIGGER trg_audit_event_immutable
    BEFORE UPDATE OR DELETE OR TRUNCATE ON public."audit_event"
    FOR EACH STATEMENT
    EXECUTE FUNCTION public.trg_reject_immutable_mutation();

CREATE OR REPLACE FUNCTION public.trg_reject_direct_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF pg_trigger_depth() <= 1 THEN
        RAISE EXCEPTION 'Table %.% is immutable and does not allow direct % operations',
            TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP;
    END IF;
    RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_matter_note_revision_reject_delete ON public."matter_note_revision";
CREATE TRIGGER trg_matter_note_revision_reject_delete
    BEFORE DELETE ON public."matter_note_revision"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_reject_direct_delete();

DROP TRIGGER IF EXISTS trg_hearing_result_reject_delete ON public."hearing_result";
CREATE TRIGGER trg_hearing_result_reject_delete
    BEFORE DELETE ON public."hearing_result"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_reject_direct_delete();

-- 7. [M1] AFTER UPDATE matter-scope immutability on document and proceeding
CREATE OR REPLACE FUNCTION public.trg_document_matter_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF NEW."matter_id" IS DISTINCT FROM OLD."matter_id" THEN
        IF EXISTS (SELECT 1 FROM public."expense" WHERE "evidence_document_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_agreement" WHERE "agreement_document_id" = OLD."id") THEN
            RAISE EXCEPTION 'Cannot modify matter_id of document (%) while referenced by financial records', OLD."id";
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_document_matter_immutable ON public."document";
CREATE TRIGGER trg_document_matter_immutable
    AFTER UPDATE OF "matter_id" ON public."document"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_document_matter_immutable();

CREATE OR REPLACE FUNCTION public.trg_proceeding_matter_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF NEW."matterId" IS DISTINCT FROM OLD."matterId" THEN
        IF EXISTS (SELECT 1 FROM public."expense" WHERE "proceeding_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."hearing" WHERE "proceeding_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."deadline" WHERE "proceeding_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."task" WHERE "proceeding_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."document" WHERE "proceeding_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."proceeding_party" WHERE "proceedingId" = OLD."id") THEN
            RAISE EXCEPTION 'Cannot modify matterId of proceeding (%) while referenced by child or financial records', OLD."id";
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_proceeding_matter_immutable ON public."proceeding";
CREATE TRIGGER trg_proceeding_matter_immutable
    AFTER UPDATE OF "matterId" ON public."proceeding"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_proceeding_matter_immutable();

-- 8. [M2] Harden trg_money_allocation_integrity
CREATE OR REPLACE FUNCTION public.trg_money_allocation_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_recv RECORD;
    v_settle RECORD;
    v_adj RECORD;
    v_target RECORD;
    v_released_sum BIGINT;
BEGIN
    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id", ma."type",
           mt."status" AS tx_status, mt."kind" AS tx_kind
    INTO v_recv
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."id" = NEW."receivable_line_id"
    FOR SHARE OF mt;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'money_allocation references unknown receivable_line_id (%)', NEW."receivable_line_id";
    END IF;

    IF v_recv."tx_status" <> 'POSTED'::"MoneyTransactionStatus" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) must belong to a POSTED money_transaction',
            NEW."receivable_line_id";
    END IF;

    IF v_recv."type" NOT IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType")
       OR v_recv."side" <> 'DEBIT'::"MoneyLineSide" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) must be a DEBIT line on FEE_RECEIVABLE or EXPENSE_RECEIVABLE',
            NEW."receivable_line_id";
    END IF;

    IF v_recv."tx_kind" NOT IN (
        'FEE_CHARGE'::"MoneyTransactionKind",
        'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind",
        'OPENING_BALANCE'::"MoneyTransactionKind",
        'FEE_ADJUSTMENT'::"MoneyTransactionKind"
    ) THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) belongs to unsupported receivable kind (%)',
            NEW."receivable_line_id", v_recv."tx_kind";
    END IF;

    IF v_recv."type" = 'FEE_RECEIVABLE'::"MoneyAccountType"
       AND v_recv."tx_kind" = 'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) kind REIMBURSABLE_EXPENSE cannot target FEE_RECEIVABLE',
            NEW."receivable_line_id";
    END IF;

    IF v_recv."type" = 'EXPENSE_RECEIVABLE'::"MoneyAccountType"
       AND v_recv."tx_kind" IN (
           'FEE_CHARGE'::"MoneyTransactionKind",
           'FEE_ADJUSTMENT'::"MoneyTransactionKind"
       ) THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) kind (%) cannot target EXPENSE_RECEIVABLE',
            NEW."receivable_line_id", v_recv."tx_kind";
    END IF;

    SELECT ml."id", ml."transaction_id", ml."side", ml."matter_id", ml."client_matter_party_id", ma."type",
           mt."status" AS tx_status, mt."kind" AS tx_kind
    INTO v_settle
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."id" = NEW."settlement_line_id"
    FOR SHARE OF mt;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'money_allocation references unknown settlement_line_id (%)', NEW."settlement_line_id";
    END IF;

    IF v_settle."tx_status" <> 'POSTED'::"MoneyTransactionStatus" THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) must belong to a POSTED money_transaction',
            NEW."settlement_line_id";
    END IF;

    IF v_recv."matter_id" IS NULL
       OR v_recv."client_matter_party_id" IS NULL
       OR v_settle."matter_id" IS NULL
       OR v_settle."client_matter_party_id" IS NULL THEN
        RAISE EXCEPTION 'money_allocation lines must have non-null (matter_id, client_matter_party_id) scope';
    END IF;

    IF v_recv."matter_id" IS DISTINCT FROM v_settle."matter_id"
       OR v_recv."client_matter_party_id" IS DISTINCT FROM v_settle."client_matter_party_id" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) and settlement_line_id (%) must share (matter_id, client_matter_party_id)',
            NEW."receivable_line_id", NEW."settlement_line_id";
    END IF;

    IF v_recv."transaction_id" = v_settle."transaction_id" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) and settlement_line_id (%) cannot belong to the same transaction',
            NEW."receivable_line_id", NEW."settlement_line_id";
    END IF;

    IF v_settle."type" IS DISTINCT FROM v_recv."type"
       OR v_settle."side" <> 'CREDIT'::"MoneyLineSide" THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) must be a CREDIT line on matching % account',
            NEW."settlement_line_id", v_recv."type";
    END IF;

    IF v_settle."tx_kind" NOT IN (
        'FEE_PAYMENT'::"MoneyTransactionKind",
        'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind",
        'ADVANCE_TO_FEE'::"MoneyTransactionKind",
        'MIXED_RECEIPT'::"MoneyTransactionKind",
        'FEE_ADJUSTMENT'::"MoneyTransactionKind"
    ) THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) belongs to unsupported settlement kind (%)',
            NEW."settlement_line_id", v_settle."tx_kind";
    END IF;

    IF v_recv."type" = 'FEE_RECEIVABLE'::"MoneyAccountType"
       AND v_settle."tx_kind" = 'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind" THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) kind EXPENSE_REIMBURSEMENT cannot settle FEE_RECEIVABLE',
            NEW."settlement_line_id";
    END IF;

    IF v_recv."type" = 'EXPENSE_RECEIVABLE'::"MoneyAccountType"
       AND v_settle."tx_kind" IN (
           'FEE_PAYMENT'::"MoneyTransactionKind",
           'ADVANCE_TO_FEE'::"MoneyTransactionKind",
           'FEE_ADJUSTMENT'::"MoneyTransactionKind"
       ) THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) kind (%) cannot settle EXPENSE_RECEIVABLE',
            NEW."settlement_line_id", v_settle."tx_kind";
    END IF;

    IF NEW."action" = 'RELEASE'::"MoneyAllocationAction" THEN
        IF NEW."releases_allocation_id" IS NULL THEN
            RAISE EXCEPTION 'money_allocation RELEASE requires releases_allocation_id';
        END IF;

        IF NEW."adjustment_transaction_id" IS NULL THEN
            RAISE EXCEPTION 'money_allocation RELEASE requires adjustment_transaction_id';
        END IF;

        SELECT "id", "status", "kind", "matter_id", "reversal_of_id", "refund_of_id"
        INTO v_adj
        FROM public."money_transaction"
        WHERE "id" = NEW."adjustment_transaction_id"
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_allocation RELEASE references unknown adjustment_transaction_id (%)',
                NEW."adjustment_transaction_id";
        END IF;

        IF v_adj."status" <> 'POSTED'::"MoneyTransactionStatus"
           OR v_adj."kind" NOT IN (
               'REVERSAL'::"MoneyTransactionKind",
               'REFUND'::"MoneyTransactionKind",
               'FEE_ADJUSTMENT'::"MoneyTransactionKind"
           ) THEN
            RAISE EXCEPTION 'money_allocation RELEASE adjustment_transaction_id (%) must be a POSTED REVERSAL, REFUND, or FEE_ADJUSTMENT',
                NEW."adjustment_transaction_id";
        END IF;

        IF v_adj."matter_id" IS NOT NULL AND v_adj."matter_id" IS DISTINCT FROM v_recv."matter_id" THEN
            RAISE EXCEPTION 'money_allocation RELEASE adjustment_transaction_id (%) matter_id (%) does not match allocation matter_id (%)',
                NEW."adjustment_transaction_id", v_adj."matter_id", v_recv."matter_id";
        END IF;

        IF v_adj."kind" = 'REVERSAL'::"MoneyTransactionKind"
           AND (v_adj."reversal_of_id" IS NULL
                OR v_adj."reversal_of_id" NOT IN (v_recv."transaction_id", v_settle."transaction_id")) THEN
            RAISE EXCEPTION 'money_allocation RELEASE REVERSAL adjustment_transaction_id (%) must reverse receivable or settlement transaction',
                NEW."adjustment_transaction_id";
        END IF;

        IF v_adj."kind" = 'REFUND'::"MoneyTransactionKind"
           AND v_adj."refund_of_id" IS DISTINCT FROM v_settle."transaction_id" THEN
            RAISE EXCEPTION 'money_allocation RELEASE REFUND adjustment_transaction_id (%) must refund settlement transaction (%)',
                NEW."adjustment_transaction_id", v_settle."transaction_id";
        END IF;

        SELECT "id", "action", "receivable_line_id", "settlement_line_id", "amount_piastres"
        INTO v_target
        FROM public."money_allocation"
        WHERE "id" = NEW."releases_allocation_id"
        FOR NO KEY UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_allocation RELEASE references unknown releases_allocation_id (%)',
                NEW."releases_allocation_id";
        END IF;

        IF v_target."action" <> 'APPLY'::"MoneyAllocationAction" THEN
            RAISE EXCEPTION 'money_allocation RELEASE target (%) must have action APPLY',
                NEW."releases_allocation_id";
        END IF;

        IF v_target."receivable_line_id" IS DISTINCT FROM NEW."receivable_line_id"
           OR v_target."settlement_line_id" IS DISTINCT FROM NEW."settlement_line_id" THEN
            RAISE EXCEPTION 'money_allocation RELEASE (%) must match target APPLY (receivable_line_id, settlement_line_id)',
                NEW."releases_allocation_id";
        END IF;

        SELECT COALESCE(SUM("amount_piastres"), 0)::BIGINT
        INTO v_released_sum
        FROM public."money_allocation"
        WHERE "action" = 'RELEASE'::"MoneyAllocationAction"
          AND "releases_allocation_id" = NEW."releases_allocation_id";

        IF v_released_sum + NEW."amount_piastres" > v_target."amount_piastres" THEN
            RAISE EXCEPTION 'money_allocation RELEASE cumulative sum (% + %) exceeds target APPLY amount (%) for allocation (%)',
                v_released_sum, NEW."amount_piastres", v_target."amount_piastres", NEW."releases_allocation_id";
        END IF;
    ELSE
        IF EXISTS (
            SELECT 1 FROM public."money_transaction"
            WHERE "reversal_of_id" = v_recv."transaction_id"
              AND "status" = 'POSTED'::"MoneyTransactionStatus"
        ) THEN
            RAISE EXCEPTION 'money_allocation APPLY receivable transaction (%) already has a POSTED REVERSAL',
                v_recv."transaction_id";
        END IF;

        IF EXISTS (
            SELECT 1 FROM public."money_transaction"
            WHERE "reversal_of_id" = v_settle."transaction_id"
              AND "status" = 'POSTED'::"MoneyTransactionStatus"
        ) THEN
            RAISE EXCEPTION 'money_allocation APPLY settlement transaction (%) already has a POSTED REVERSAL',
                v_settle."transaction_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

-- 9. [M5] Harden trg_money_line_integrity and trg_assert_posted_transaction_balanced
CREATE OR REPLACE FUNCTION public.trg_money_line_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_acct RECORD;
    v_tx RECORD;
    v_orig_line RECORD;
BEGIN
    SELECT "matter_id", "client_matter_party_id"
    INTO v_acct
    FROM public."money_account"
    WHERE "id" = NEW."account_id";

    IF NOT FOUND THEN
        RAISE EXCEPTION 'money_line references unknown money_account (account_id=%)', NEW."account_id";
    END IF;

    IF NEW."matter_id" IS DISTINCT FROM v_acct."matter_id"
       OR NEW."client_matter_party_id" IS DISTINCT FROM v_acct."client_matter_party_id" THEN
        RAISE EXCEPTION 'money_line dimensions (matter_id=%, client_matter_party_id=%) must match money_account (account_id=%)',
            NEW."matter_id", NEW."client_matter_party_id", NEW."account_id";
    END IF;

    SELECT "matter_id", "kind", "reversal_of_id", "refund_of_id"
    INTO v_tx
    FROM public."money_transaction"
    WHERE "id" = NEW."transaction_id"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'money_line references unknown money_transaction (transaction_id=%)', NEW."transaction_id";
    END IF;

    IF v_tx."matter_id" IS NOT NULL
       AND NEW."matter_id" IS NOT NULL
       AND v_tx."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
        RAISE EXCEPTION 'money_line matter_id (%) does not match money_transaction matter_id (%)',
            NEW."matter_id", v_tx."matter_id";
    END IF;

    IF NEW."matter_id" IS NOT NULL THEN
        PERFORM 1
        FROM public."matter_party"
        WHERE "id" = NEW."client_matter_party_id"
          AND "matterId" = NEW."matter_id"
          AND "role" = 'CLIENT'::"MatterPartyRole"
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_line client_matter_party_id (%) does not belong to a CLIENT on matter_id (%)',
                NEW."client_matter_party_id", NEW."matter_id";
        END IF;
    END IF;

    IF NEW."original_line_id" IS NOT NULL THEN
        IF v_tx."kind" NOT IN ('REVERSAL'::"MoneyTransactionKind", 'REFUND'::"MoneyTransactionKind") THEN
            RAISE EXCEPTION 'money_line original_line_id (%) is only allowed on REVERSAL or REFUND transactions (kind=%)',
                NEW."original_line_id", v_tx."kind";
        END IF;

        SELECT "id", "transaction_id", "account_id", "side"
        INTO v_orig_line
        FROM public."money_line"
        WHERE "id" = NEW."original_line_id"
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_line references unknown original_line_id (%)', NEW."original_line_id";
        END IF;

        IF v_tx."kind" = 'REVERSAL'::"MoneyTransactionKind"
           AND v_orig_line."transaction_id" IS DISTINCT FROM v_tx."reversal_of_id" THEN
            RAISE EXCEPTION 'REVERSAL money_line original_line_id (%) must belong to reversal_of_id (%)',
                NEW."original_line_id", v_tx."reversal_of_id";
        END IF;

        IF v_tx."kind" = 'REFUND'::"MoneyTransactionKind"
           AND v_orig_line."transaction_id" IS DISTINCT FROM v_tx."refund_of_id" THEN
            RAISE EXCEPTION 'REFUND money_line original_line_id (%) must belong to refund_of_id (%)',
                NEW."original_line_id", v_tx."refund_of_id";
        END IF;

        IF v_orig_line."account_id" IS DISTINCT FROM NEW."account_id"
           OR v_orig_line."side" = NEW."side" THEN
            RAISE EXCEPTION 'money_line original_line_id (%) must have same account_id and opposite side',
                NEW."original_line_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_assert_posted_transaction_balanced(p_tx_id TEXT)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_status "MoneyTransactionStatus";
    v_total BIGINT;
    v_kind "MoneyTransactionKind";
    v_reversal_of_id TEXT;
    v_count INTEGER;
    v_debit BIGINT;
    v_credit BIGINT;
BEGIN
    SELECT "status", "total_amount_piastres", "kind", "reversal_of_id"
    INTO v_status, v_total, v_kind, v_reversal_of_id
    FROM public."money_transaction"
    WHERE "id" = p_tx_id
    FOR SHARE;

    IF NOT FOUND OR v_status <> 'POSTED' THEN
        RETURN;
    END IF;

    SELECT
        COUNT(*)::INTEGER,
        COALESCE(SUM(CASE WHEN "side" = 'DEBIT' THEN "amount_piastres" ELSE 0 END), 0)::BIGINT,
        COALESCE(SUM(CASE WHEN "side" = 'CREDIT' THEN "amount_piastres" ELSE 0 END), 0)::BIGINT
    INTO v_count, v_debit, v_credit
    FROM public."money_line"
    WHERE "transaction_id" = p_tx_id;

    IF v_count < 2 OR v_debit <= 0 OR v_credit <= 0 OR v_debit <> v_credit OR v_debit <> v_total THEN
        RAISE EXCEPTION 'Posted money_transaction "%" is unbalanced or incomplete (lines=%, debits=%, credits=%, total=%)',
            p_tx_id, v_count, v_debit, v_credit, v_total;
    END IF;

    IF v_kind = 'REVERSAL'::"MoneyTransactionKind" THEN
        IF v_reversal_of_id IS NULL THEN
            RAISE EXCEPTION 'Posted REVERSAL money_transaction "%" must specify reversal_of_id', p_tx_id;
        END IF;

        IF EXISTS (
            WITH rev_totals AS (
                SELECT "account_id", "side", SUM("amount_piastres")::BIGINT AS total
                FROM public."money_line"
                WHERE "transaction_id" = p_tx_id
                GROUP BY "account_id", "side"
            ),
            orig_flipped AS (
                SELECT
                    "account_id",
                    CASE
                        WHEN "side" = 'DEBIT'::"MoneyLineSide" THEN 'CREDIT'::"MoneyLineSide"
                        ELSE 'DEBIT'::"MoneyLineSide"
                    END AS side,
                    SUM("amount_piastres")::BIGINT AS total
                FROM public."money_line"
                WHERE "transaction_id" = v_reversal_of_id
                GROUP BY "account_id", "side"
            )
            SELECT 1
            FROM rev_totals r
            FULL OUTER JOIN orig_flipped o
              ON r."account_id" = o."account_id"
             AND r."side" = o."side"
            WHERE r."total" IS DISTINCT FROM o."total"
        ) THEN
            RAISE EXCEPTION 'Posted REVERSAL money_transaction "%" lines must exactly mirror opposite side per-account sums of original transaction "%"',
                p_tx_id, v_reversal_of_id;
        END IF;
    END IF;
END;
$$;

-- 10. [L14] Drop redundant proceeding_numberNormalized_yearLabel_idx
DROP INDEX IF EXISTS "proceeding_numberNormalized_yearLabel_idx";
