-- [DB P0-2] Deterministic locking in trg_money_allocation_bounds()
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
        FOR UPDATE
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

-- [DB P0-3] FOR SHARE on money_transaction in trg_money_line_immutable() & trg_assert_posted_transaction_balanced()
CREATE OR REPLACE FUNCTION public.trg_money_line_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_status "MoneyTransactionStatus";
BEGIN
    SELECT "status"
    INTO v_status
    FROM public."money_transaction"
    WHERE "id" = OLD."transaction_id"
    FOR SHARE;

    IF v_status = 'POSTED'::"MoneyTransactionStatus" THEN
        RAISE EXCEPTION 'money_line rows for POSTED money_transaction are immutable and cannot be updated or deleted (id=%, transaction_id=%)',
            OLD."id", OLD."transaction_id";
    END IF;

    IF TG_OP = 'UPDATE' AND NEW."transaction_id" IS DISTINCT FROM OLD."transaction_id" THEN
        SELECT "status"
        INTO v_status
        FROM public."money_transaction"
        WHERE "id" = NEW."transaction_id"
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_line references unknown money_transaction (transaction_id=%)', NEW."transaction_id";
        END IF;

        IF v_status = 'POSTED'::"MoneyTransactionStatus" THEN
            RAISE EXCEPTION 'Cannot move money_line into POSTED money_transaction (id=%, transaction_id=%)',
                OLD."id", NEW."transaction_id";
        END IF;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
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
    v_count INTEGER;
    v_debit BIGINT;
    v_credit BIGINT;
BEGIN
    SELECT "status", "total_amount_piastres"
    INTO v_status, v_total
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
END;
$$;

-- [DB P1-1] Validate approved_transaction_id in trg_assert_fee_agreement_charges()
CREATE OR REPLACE FUNCTION public.trg_assert_fee_agreement_charges(p_agreement_id TEXT)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_ag RECORD;
    v_tx RECORD;
    v_charge_count INTEGER;
    v_charge_sum BIGINT;
    v_mismatch_count INTEGER;
BEGIN
    SELECT "id", "status", "matter_id", "client_matter_party_id", "total_amount_piastres", "approved_transaction_id"
    INTO v_ag
    FROM public."fee_agreement"
    WHERE "id" = p_agreement_id;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF v_ag."status" <> 'APPROVED'::"FeeAgreementStatus" THEN
        IF EXISTS (
            SELECT 1
            FROM public."fee_charge"
            WHERE "fee_agreement_id" = p_agreement_id
        ) THEN
            RAISE EXCEPTION 'fee_charge rows are only allowed for APPROVED fee_agreement (fee_agreement_id=%, status=%)',
                p_agreement_id, v_ag."status";
        END IF;
        RETURN;
    END IF;

    SELECT "status", "kind", "matter_id", "total_amount_piastres"
    INTO v_tx
    FROM public."money_transaction"
    WHERE "id" = v_ag."approved_transaction_id"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Approved fee_agreement (%) references unknown approved_transaction_id (%)',
            p_agreement_id, v_ag."approved_transaction_id";
    END IF;

    IF v_tx."status" <> 'POSTED'::"MoneyTransactionStatus"
       OR v_tx."kind" <> 'FEE_CHARGE'::"MoneyTransactionKind"
       OR v_tx."matter_id" IS DISTINCT FROM v_ag."matter_id"
       OR v_tx."total_amount_piastres" <> v_ag."total_amount_piastres" THEN
        RAISE EXCEPTION 'Approved fee_agreement (%) approved_transaction_id (%) must be a POSTED FEE_CHARGE for matching matter_id and total_amount_piastres',
            p_agreement_id, v_ag."approved_transaction_id";
    END IF;

    SELECT
        COUNT(*)::INTEGER,
        COALESCE(SUM(fc."amount_piastres"), 0)::BIGINT,
        COUNT(*) FILTER (
            WHERE fc."matter_id" IS DISTINCT FROM v_ag."matter_id"
               OR fc."client_matter_party_id" IS DISTINCT FROM v_ag."client_matter_party_id"
               OR ml."transaction_id" IS DISTINCT FROM v_ag."approved_transaction_id"
        )::INTEGER
    INTO v_charge_count, v_charge_sum, v_mismatch_count
    FROM public."fee_charge" fc
    JOIN public."money_line" ml ON ml."id" = fc."receivable_line_id"
    WHERE fc."fee_agreement_id" = p_agreement_id;

    IF v_mismatch_count > 0 THEN
        RAISE EXCEPTION 'fee_charge rows for fee_agreement (%) must match agreement (matter_id, client_matter_party_id) and approved_transaction_id',
            p_agreement_id;
    END IF;

    IF v_charge_count = 0 OR v_charge_sum <> v_ag."total_amount_piastres" THEN
        RAISE EXCEPTION 'Approved fee_agreement (%) requires SUM(fee_charge.amount_piastres) = total_amount_piastres (count=%, sum=%, total=%)',
            p_agreement_id, v_charge_count, v_charge_sum, v_ag."total_amount_piastres";
    END IF;
END;
$$;

-- [DB P1-2 & P2-4] Harden trg_money_allocation_integrity()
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
    SELECT ml."id", ml."side", ml."matter_id", ml."client_matter_party_id", ma."type",
           mt."status" AS tx_status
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

    SELECT ml."id", ml."side", ml."matter_id", ml."client_matter_party_id", ma."type",
           mt."status" AS tx_status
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

    IF v_recv."type" NOT IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType")
       OR v_recv."side" <> 'DEBIT'::"MoneyLineSide" THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) must be a DEBIT line on FEE_RECEIVABLE or EXPENSE_RECEIVABLE',
            NEW."receivable_line_id";
    END IF;

    IF v_settle."type" IS DISTINCT FROM v_recv."type"
       OR v_settle."side" <> 'CREDIT'::"MoneyLineSide" THEN
        RAISE EXCEPTION 'money_allocation settlement_line_id (%) must be a CREDIT line on matching % account',
            NEW."settlement_line_id", v_recv."type";
    END IF;

    IF NEW."action" = 'RELEASE'::"MoneyAllocationAction" THEN
        IF NEW."releases_allocation_id" IS NULL THEN
            RAISE EXCEPTION 'money_allocation RELEASE requires releases_allocation_id';
        END IF;

        IF NEW."adjustment_transaction_id" IS NULL THEN
            RAISE EXCEPTION 'money_allocation RELEASE requires adjustment_transaction_id';
        END IF;

        SELECT "id", "status", "kind", "matter_id"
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

        SELECT "id", "action", "receivable_line_id", "settlement_line_id", "amount_piastres"
        INTO v_target
        FROM public."money_allocation"
        WHERE "id" = NEW."releases_allocation_id"
        FOR UPDATE;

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
    END IF;

    RETURN NEW;
END;
$$;

-- [DB P1-3] Harden trg_receipt_transaction_guard()
CREATE OR REPLACE FUNCTION public.trg_receipt_transaction_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_tx RECORD;
BEGIN
    SELECT "kind", "status", "total_amount_piastres", "payment_method"
    INTO v_tx
    FROM public."money_transaction"
    WHERE "id" = NEW."transaction_id"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'receipt references unknown money_transaction (transaction_id=%)', NEW."transaction_id";
    END IF;

    IF v_tx."status" <> 'POSTED'::"MoneyTransactionStatus" THEN
        RAISE EXCEPTION 'receipt requires a POSTED money_transaction (transaction_id=%, status=%)',
            NEW."transaction_id", v_tx."status";
    END IF;

    IF v_tx."kind" NOT IN (
        'FEE_PAYMENT'::"MoneyTransactionKind",
        'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind",
        'ADVANCE_RECEIPT'::"MoneyTransactionKind",
        'MIXED_RECEIPT'::"MoneyTransactionKind"
    ) THEN
        RAISE EXCEPTION 'receipt requires a collection money_transaction kind (transaction_id=%, kind=%)',
            NEW."transaction_id", v_tx."kind";
    END IF;

    IF v_tx."total_amount_piastres" <> NEW."amount_piastres" THEN
        RAISE EXCEPTION 'receipt amount_piastres (%) must match money_transaction total_amount_piastres (%)',
            NEW."amount_piastres", v_tx."total_amount_piastres";
    END IF;

    IF v_tx."payment_method" IS NULL
       OR v_tx."payment_method" IS DISTINCT FROM NEW."payment_method" THEN
        RAISE EXCEPTION 'receipt payment_method (%) must match money_transaction payment_method (%)',
            NEW."payment_method", v_tx."payment_method";
    END IF;

    RETURN NEW;
END;
$$;

-- [DB P1-4 & P2-3] Require CLIENT role on matter_party, check money_line.matter_id vs money_transaction.matter_id, and guard matter_party updates
CREATE OR REPLACE FUNCTION public.trg_money_account_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF NEW."matter_id" IS NOT NULL THEN
        PERFORM 1
        FROM public."matter_party"
        WHERE "id" = NEW."client_matter_party_id"
          AND "matterId" = NEW."matter_id"
          AND "role" = 'CLIENT'::"MatterPartyRole"
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_account client_matter_party_id (%) does not belong to a CLIENT on matter_id (%)',
                NEW."client_matter_party_id", NEW."matter_id";
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_money_line_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_acct RECORD;
    v_tx_matter_id TEXT;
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

    SELECT "matter_id"
    INTO v_tx_matter_id
    FROM public."money_transaction"
    WHERE "id" = NEW."transaction_id"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'money_line references unknown money_transaction (transaction_id=%)', NEW."transaction_id";
    END IF;

    IF v_tx_matter_id IS NOT NULL
       AND NEW."matter_id" IS NOT NULL
       AND v_tx_matter_id IS DISTINCT FROM NEW."matter_id" THEN
        RAISE EXCEPTION 'money_line matter_id (%) does not match money_transaction matter_id (%)',
            NEW."matter_id", v_tx_matter_id;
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

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_fee_agreement_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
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
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_fee_charge_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_line RECORD;
BEGIN
    PERFORM 1
    FROM public."matter_party"
    WHERE "id" = NEW."client_matter_party_id"
      AND "matterId" = NEW."matter_id"
      AND "role" = 'CLIENT'::"MatterPartyRole"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'fee_charge client_matter_party_id (%) does not belong to a CLIENT on matter_id (%)',
            NEW."client_matter_party_id", NEW."matter_id";
    END IF;

    SELECT ml."side", ml."amount_piastres", ml."matter_id", ml."client_matter_party_id", ma."type"
    INTO v_line
    FROM public."money_line" ml
    JOIN public."money_account" ma ON ma."id" = ml."account_id"
    WHERE ml."id" = NEW."receivable_line_id";

    IF NOT FOUND THEN
        RAISE EXCEPTION 'fee_charge references unknown receivable_line_id (%)', NEW."receivable_line_id";
    END IF;

    IF v_line."side" <> 'DEBIT'
       OR v_line."type" <> 'FEE_RECEIVABLE'
       OR v_line."matter_id" IS DISTINCT FROM NEW."matter_id"
       OR v_line."client_matter_party_id" IS DISTINCT FROM NEW."client_matter_party_id"
       OR v_line."amount_piastres" <> NEW."amount_piastres" THEN
        RAISE EXCEPTION 'fee_charge receivable_line_id (%) must be a DEBIT line on a matching FEE_RECEIVABLE account with amount %',
            NEW."receivable_line_id", NEW."amount_piastres";
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_matter_party_finance_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
BEGIN
    IF NEW."matterId" IS DISTINCT FROM OLD."matterId"
       OR NEW."role" IS DISTINCT FROM OLD."role" THEN
        IF EXISTS (SELECT 1 FROM public."money_account" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."money_line" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_agreement" WHERE "client_matter_party_id" = OLD."id")
           OR EXISTS (SELECT 1 FROM public."fee_charge" WHERE "client_matter_party_id" = OLD."id") THEN
            RAISE EXCEPTION 'Cannot modify matterId or role of matter_party (%) while referenced by financial records', OLD."id";
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_matter_party_finance_immutable ON public."matter_party";

CREATE TRIGGER trg_matter_party_finance_immutable
    BEFORE UPDATE OF "matterId", "role" ON public."matter_party"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_matter_party_finance_immutable();

-- [DB P2-2] Harden trg_money_transaction_reversal_guard() for reversal parity and refund_of_id validation
CREATE OR REPLACE FUNCTION public.trg_money_transaction_reversal_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_orig RECORD;
BEGIN
    IF NEW."reversal_of_id" IS NOT NULL THEN
        SELECT "kind", "status", "matter_id", "total_amount_piastres"
        INTO v_orig
        FROM public."money_transaction"
        WHERE "id" = NEW."reversal_of_id"
        FOR SHARE;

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
    END IF;

    IF NEW."refund_of_id" IS NOT NULL THEN
        SELECT "kind", "status", "matter_id"
        INTO v_orig
        FROM public."money_transaction"
        WHERE "id" = NEW."refund_of_id"
        FOR SHARE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'money_transaction refund_of_id (%) does not exist', NEW."refund_of_id";
        END IF;

        IF v_orig."kind" IN ('REVERSAL'::"MoneyTransactionKind", 'REFUND'::"MoneyTransactionKind") THEN
            RAISE EXCEPTION 'Cannot refund a % money_transaction (refund_of_id=%)', v_orig."kind", NEW."refund_of_id";
        END IF;

        IF v_orig."status" <> 'POSTED'::"MoneyTransactionStatus" THEN
            RAISE EXCEPTION 'Cannot refund a non-POSTED money_transaction (refund_of_id=%, status=%)',
                NEW."refund_of_id", v_orig."status";
        END IF;

        IF v_orig."matter_id" IS NOT NULL AND v_orig."matter_id" IS DISTINCT FROM NEW."matter_id" THEN
            RAISE EXCEPTION 'Refund money_transaction matter_id (%) must match original matter_id (%)',
                NEW."matter_id", v_orig."matter_id";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_money_transaction_reversal_guard ON public."money_transaction";

CREATE TRIGGER trg_money_transaction_reversal_guard
    BEFORE INSERT OR UPDATE OF "reversal_of_id", "refund_of_id", "matter_id", "total_amount_piastres" ON public."money_transaction"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_money_transaction_reversal_guard();

-- [DB P2-5 & P3-2] Receipt year prefix & non-blank actor/reason CHECK constraints
ALTER TABLE public."receipt"
    ADD CONSTRAINT "receipt_year_prefix_check"
    CHECK (left("receipt_number", 8) = 'RCP-' || "year"::text);

ALTER TABLE public."money_transaction"
    ADD CONSTRAINT "money_transaction_posted_by_not_blank_check"
        CHECK ("posted_by_id" IS NULL OR btrim("posted_by_id") <> ''),
    ADD CONSTRAINT "money_transaction_reversal_reason_check"
        CHECK ("kind" <> 'REVERSAL'::"MoneyTransactionKind" OR ("reason" IS NOT NULL AND btrim("reason") <> ''));

ALTER TABLE public."fee_agreement"
    ADD CONSTRAINT "fee_agreement_approved_by_not_blank_check"
        CHECK ("approved_by_id" IS NULL OR btrim("approved_by_id") <> ''),
    ADD CONSTRAINT "fee_agreement_cancelled_reason_check"
        CHECK ("status" <> 'CANCELLED'::"FeeAgreementStatus" OR ("cancelled_reason" IS NOT NULL AND btrim("cancelled_reason") <> ''));