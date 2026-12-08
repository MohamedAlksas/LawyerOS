-- T15 Final Audit Remediation:
-- 1. Enforce REFUND RELEASE allocation semantic and amount bounds in trg_money_allocation_integrity()
--    (must match a DEBIT line in the REFUND tx referencing settlement_line_id with matching matter/client,
--    and cumulative RELEASEs on that settlement_line_id cannot exceed that REFUND DEBIT line's amount).
-- 2. Enforce commit-time REFUND RELEASE invariants in trg_assert_posted_transaction_balanced(p_tx_id)
--    (no stray RELEASE targeting a line not refunded by p_tx_id, and release sum <= own DEBIT line amount).

-- 1. Harden trg_money_allocation_integrity
CREATE OR REPLACE FUNCTION public.trg_money_allocation_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_recv RECORD;
    v_settle RECORD;
    v_adj RECORD;
    v_target RECORD;
    v_released_sum BIGINT;
    v_adj_release_sum BIGINT;
    v_refund_line_amount BIGINT;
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

    IF v_recv."tx_kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml2
           JOIN public."money_account" ma2 ON ma2."id" = ml2."account_id"
           WHERE ml2."transaction_id" = v_recv."transaction_id"
             AND ma2."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
       ) THEN
        RAISE EXCEPTION 'money_allocation receivable_line_id (%) from RECLASSIFY_FEE_TO_ADVANCE cannot be allocated directly',
            NEW."receivable_line_id";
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

        SELECT "id", "status", "kind", "matter_id", "total_amount_piastres", "reversal_of_id", "refund_of_id"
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

        IF EXISTS (
            SELECT 1
            FROM public."money_transaction" rev
            WHERE rev."reversal_of_id" = v_adj."id"
              AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
              AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
        ) THEN
            RAISE EXCEPTION 'money_allocation RELEASE adjustment_transaction_id (%) already has a POSTED REVERSAL',
                NEW."adjustment_transaction_id";
        END IF;

        IF v_adj."matter_id" IS NOT NULL AND v_adj."matter_id" IS DISTINCT FROM v_recv."matter_id" THEN
            RAISE EXCEPTION 'money_allocation RELEASE adjustment_transaction_id (%) matter_id (%) does not match allocation matter_id (%)',
                NEW."adjustment_transaction_id", v_adj."matter_id", v_recv."matter_id";
        END IF;

        IF v_adj."kind" = 'REVERSAL'::"MoneyTransactionKind"
           AND v_adj."reversal_of_id" IS DISTINCT FROM v_settle."transaction_id" THEN
            RAISE EXCEPTION 'money_allocation RELEASE REVERSAL adjustment_transaction_id (%) must reverse settlement transaction (%)',
                NEW."adjustment_transaction_id", v_settle."transaction_id";
        END IF;

        IF v_adj."kind" = 'REFUND'::"MoneyTransactionKind" THEN
            IF v_adj."refund_of_id" IS DISTINCT FROM v_settle."transaction_id" THEN
                RAISE EXCEPTION 'money_allocation RELEASE REFUND adjustment_transaction_id (%) must refund settlement transaction (%)',
                    NEW."adjustment_transaction_id", v_settle."transaction_id";
            END IF;

            IF v_recv."type" NOT IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType")
               OR v_settle."tx_kind" NOT IN (
                   'FEE_PAYMENT'::"MoneyTransactionKind",
                   'EXPENSE_REIMBURSEMENT'::"MoneyTransactionKind",
                   'MIXED_RECEIPT'::"MoneyTransactionKind"
               ) THEN
                RAISE EXCEPTION 'money_allocation RELEASE REFUND (%) requires FEE_RECEIVABLE/EXPENSE_RECEIVABLE and matching settlement kind',
                    NEW."adjustment_transaction_id";
            END IF;

            SELECT COALESCE(SUM(ml."amount_piastres"), 0)::BIGINT
            INTO v_refund_line_amount
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = v_adj."id"
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND ml."original_line_id" = v_settle."id"
              AND ma."type" = v_recv."type"
              AND ml."matter_id" = v_recv."matter_id"
              AND ml."client_matter_party_id" = v_recv."client_matter_party_id";

            IF v_refund_line_amount <= 0 THEN
                RAISE EXCEPTION 'money_allocation RELEASE REFUND (%) requires a matching DEBIT line referencing settlement_line_id (%)',
                    NEW."adjustment_transaction_id", v_settle."id";
            END IF;

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_adj_release_sum
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = v_adj."id"
              AND ma."settlement_line_id" = v_settle."id"
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
              AND ma."id" <> NEW."id";

            IF v_adj_release_sum + NEW."amount_piastres" > v_refund_line_amount THEN
                RAISE EXCEPTION 'money_allocation RELEASE cumulative sum (% + %) exceeds REFUND debit line amount (%) for settlement_line_id (%)',
                    v_adj_release_sum, NEW."amount_piastres", v_refund_line_amount, v_settle."id";
            END IF;
        END IF;

        IF v_adj."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind" THEN
            IF v_recv."type" <> 'FEE_RECEIVABLE'::"MoneyAccountType"
               OR v_settle."tx_kind" NOT IN ('FEE_PAYMENT'::"MoneyTransactionKind", 'MIXED_RECEIPT'::"MoneyTransactionKind") THEN
                RAISE EXCEPTION 'money_allocation RELEASE FEE_ADJUSTMENT (%) requires FEE_RECEIVABLE and FEE_PAYMENT/MIXED_RECEIPT settlement',
                    NEW."adjustment_transaction_id";
            END IF;

            IF NOT EXISTS (
                SELECT 1
                FROM public."money_line" ml_adv
                JOIN public."money_account" ma_adv ON ma_adv."id" = ml_adv."account_id"
                WHERE ml_adv."transaction_id" = v_adj."id"
                  AND ma_adv."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
                  AND ml_adv."side" = 'CREDIT'::"MoneyLineSide"
                  AND ml_adv."matter_id" = v_recv."matter_id"
                  AND ml_adv."client_matter_party_id" = v_recv."client_matter_party_id"
            ) OR NOT EXISTS (
                SELECT 1
                FROM public."money_line" ml_fee
                JOIN public."money_account" ma_fee ON ma_fee."id" = ml_fee."account_id"
                WHERE ml_fee."transaction_id" = v_adj."id"
                  AND ma_fee."type" = 'FEE_RECEIVABLE'::"MoneyAccountType"
                  AND ml_fee."side" = 'DEBIT'::"MoneyLineSide"
                  AND ml_fee."matter_id" = v_recv."matter_id"
                  AND ml_fee."client_matter_party_id" = v_recv."client_matter_party_id"
            ) THEN
                RAISE EXCEPTION 'money_allocation RELEASE FEE_ADJUSTMENT (%) must be a matching RECLASSIFY_FEE_TO_ADVANCE for (matter_id=%, client_matter_party_id=%)',
                    NEW."adjustment_transaction_id", v_recv."matter_id", v_recv."client_matter_party_id";
            END IF;

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_adj_release_sum
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = v_adj."id"
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
              AND ma."id" <> NEW."id";

            IF v_adj_release_sum + NEW."amount_piastres" > v_adj."total_amount_piastres" THEN
                RAISE EXCEPTION 'money_allocation RELEASE cumulative sum (% + %) exceeds FEE_ADJUSTMENT total (%)',
                    v_adj_release_sum, NEW."amount_piastres", v_adj."total_amount_piastres";
            END IF;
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

        SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
        INTO v_released_sum
        FROM public."money_allocation" ma
        LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
        WHERE ma."action" = 'RELEASE'::"MoneyAllocationAction"
          AND ma."releases_allocation_id" = NEW."releases_allocation_id"
          AND ma."id" <> NEW."id"
          AND NOT (
              adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
              AND EXISTS (
                  SELECT 1
                  FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = adj."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
          );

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

-- 2. Harden trg_assert_posted_transaction_balanced for commit-time REFUND RELEASE bounds
CREATE OR REPLACE FUNCTION public.trg_assert_posted_transaction_balanced(p_tx_id TEXT)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_status "MoneyTransactionStatus";
    v_total BIGINT;
    v_kind "MoneyTransactionKind";
    v_reversal_of_id TEXT;
    v_refund_of_id TEXT;
    v_count INTEGER;
    v_debit BIGINT;
    v_credit BIGINT;
    v_non_bridge_count INTEGER;
    v_non_bridge_debit BIGINT;
    v_non_bridge_credit BIGINT;
    v_bridge_debit BIGINT;
    v_bridge_credit BIGINT;
    v_adj_release_sum BIGINT;
    v_orig RECORD;
    v_orig_tx_kind "MoneyTransactionKind";
    v_refunded_line_sum BIGINT;
    v_allocated_line_sum BIGINT;
    v_reclassified_line_sum BIGINT;
    v_line_net BIGINT;
    v_alloc_line RECORD;
    v_line_amount BIGINT;
    v_line_parent_tx_id TEXT;
    v_line_refunded BIGINT;
    v_line_reclassified BIGINT;
    v_cash_credit_count INTEGER;
    v_non_cash_debit_count INTEGER;
    v_this_tx_line_debit BIGINT;
    v_this_tx_release_sum BIGINT;
BEGIN
    SELECT "status", "total_amount_piastres", "kind", "reversal_of_id", "refund_of_id"
    INTO v_status, v_total, v_kind, v_reversal_of_id, v_refund_of_id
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

    IF v_kind = 'OPENING_BALANCE'::"MoneyTransactionKind" THEN
        SELECT
            COUNT(*) FILTER (WHERE ma."type" <> 'OPENING_BRIDGE'::"MoneyAccountType")::INTEGER,
            COALESCE(SUM(CASE WHEN ma."type" <> 'OPENING_BRIDGE'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)::BIGINT,
            COALESCE(SUM(CASE WHEN ma."type" <> 'OPENING_BRIDGE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)::BIGINT,
            COALESCE(SUM(CASE WHEN ma."type" = 'OPENING_BRIDGE'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)::BIGINT,
            COALESCE(SUM(CASE WHEN ma."type" = 'OPENING_BRIDGE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide" THEN ml."amount_piastres" ELSE 0 END), 0)::BIGINT
        INTO v_non_bridge_count, v_non_bridge_debit, v_non_bridge_credit, v_bridge_debit, v_bridge_credit
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        WHERE ml."transaction_id" = p_tx_id;

        IF v_non_bridge_count < 1
           OR v_non_bridge_debit <> v_bridge_credit
           OR v_non_bridge_credit <> v_bridge_debit THEN
            RAISE EXCEPTION 'Posted OPENING_BALANCE money_transaction "%" must balance client positions against OPENING_BRIDGE (non_bridge_lines=%, nb_debit=%, bridge_credit=%, nb_credit=%, bridge_debit=%)',
                p_tx_id, v_non_bridge_count, v_non_bridge_debit, v_bridge_credit, v_non_bridge_credit, v_bridge_debit;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" <> 'OPENING_BRIDGE'::"MoneyAccountType"
            GROUP BY ml."matter_id", ml."client_matter_party_id", ma."type"
            HAVING COUNT(*) > 1
        ) THEN
            RAISE EXCEPTION 'Posted OPENING_BALANCE money_transaction "%" cannot contain duplicate (matter_id, client_matter_party_id, account_type) lines',
                p_tx_id;
        END IF;

        PERFORM 1
        FROM public."money_account" ma
        WHERE ma."id" IN (
            SELECT DISTINCT ml."account_id"
            FROM public."money_line" ml
            WHERE ml."transaction_id" = p_tx_id
        )
          AND ma."type" <> 'OPENING_BRIDGE'::"MoneyAccountType"
        ORDER BY ma."id" ASC
        FOR NO KEY UPDATE;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml_new
            JOIN public."money_account" ma_new ON ma_new."id" = ml_new."account_id"
            JOIN public."money_line" ml_old ON ml_old."matter_id" = ml_new."matter_id"
                                           AND ml_old."client_matter_party_id" = ml_new."client_matter_party_id"
                                           AND ml_old."transaction_id" <> p_tx_id
            JOIN public."money_account" ma_old ON ma_old."id" = ml_old."account_id"
                                              AND ma_old."type" = ma_new."type"
            JOIN public."money_transaction" mt_old ON mt_old."id" = ml_old."transaction_id"
            WHERE ml_new."transaction_id" = p_tx_id
              AND ma_new."type" IN (
                  'FEE_RECEIVABLE'::"MoneyAccountType",
                  'EXPENSE_RECEIVABLE'::"MoneyAccountType",
                  'CLIENT_ADVANCE'::"MoneyAccountType"
              )
              AND mt_old."kind" = 'OPENING_BALANCE'::"MoneyTransactionKind"
              AND mt_old."status" = 'POSTED'::"MoneyTransactionStatus"
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = mt_old."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
        ) THEN
            RAISE EXCEPTION 'Duplicate active OPENING_BALANCE posting for same (matter_id, client_matter_party_id, account_type) on transaction "%"',
                p_tx_id;
        END IF;
    END IF;

    IF v_kind = 'FEE_ADJUSTMENT'::"MoneyTransactionKind" THEN
        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" = 'CASH_CLEARING'::"MoneyAccountType"
        ) THEN
            RAISE EXCEPTION 'Posted FEE_ADJUSTMENT money_transaction "%" cannot target CASH_CLEARING', p_tx_id;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
              AND ml."side" = 'CREDIT'::"MoneyLineSide"
        ) THEN
            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_adj_release_sum
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = p_tx_id
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction";

            IF v_adj_release_sum <> v_total THEN
                RAISE EXCEPTION 'Posted RECLASSIFY_FEE_TO_ADVANCE money_transaction "%" must release allocations equal to total_amount_piastres (released=%, total=%)',
                    p_tx_id, v_adj_release_sum, v_total;
            END IF;
        END IF;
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

        FOR v_orig IN
            SELECT ml."id", ml."side", ma."type" AS account_type
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = v_reversal_of_id
              AND ma."type" IN (
                  'FEE_RECEIVABLE'::"MoneyAccountType",
                  'EXPENSE_RECEIVABLE'::"MoneyAccountType",
                  'CLIENT_ADVANCE'::"MoneyAccountType"
              )
            ORDER BY ml."id" ASC
            FOR NO KEY UPDATE OF ml
        LOOP
            IF v_orig."account_type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType") THEN
                SELECT COALESCE(SUM(
                    CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres" ELSE -ma."amount_piastres" END
                ), 0)::BIGINT
                INTO v_line_net
                FROM public."money_allocation" ma
                LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
                WHERE ((v_orig."side" = 'DEBIT'::"MoneyLineSide" AND ma."receivable_line_id" = v_orig."id")
                   OR (v_orig."side" = 'CREDIT'::"MoneyLineSide" AND ma."settlement_line_id" = v_orig."id"))
                  AND NOT (
                      ma."action" = 'RELEASE'::"MoneyAllocationAction"
                      AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                      AND EXISTS (
                          SELECT 1
                          FROM public."money_transaction" rev
                          WHERE rev."reversal_of_id" = adj."id"
                            AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                            AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                      )
                  );

                IF v_line_net <> 0 THEN
                    RAISE EXCEPTION 'Posted REVERSAL money_transaction "%" requires releasing all money_allocation rows on original line "%" (net=%)',
                        p_tx_id, v_orig."id", v_line_net;
                END IF;
            ELSIF v_orig."account_type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND v_orig."side" = 'DEBIT'::"MoneyLineSide" THEN
                SELECT COALESCE(SUM(
                    CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END
                ), 0)::BIGINT
                INTO v_line_net
                FROM public."advance_application"
                WHERE "advance_debit_line_id" = v_orig."id";

                IF v_line_net <> 0 THEN
                    RAISE EXCEPTION 'Posted REVERSAL money_transaction "%" requires reversing all advance_application rows on original debit line "%" (net=%)',
                        p_tx_id, v_orig."id", v_line_net;
                END IF;
            ELSIF v_orig."account_type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND v_orig."side" = 'CREDIT'::"MoneyLineSide" THEN
                SELECT COALESCE(SUM(
                    CASE WHEN "reversal_of_id" IS NULL THEN "amount_piastres" ELSE -"amount_piastres" END
                ), 0)::BIGINT
                INTO v_line_net
                FROM public."advance_application"
                WHERE "advance_source_credit_line_id" = v_orig."id";

                IF v_line_net <> 0 THEN
                    RAISE EXCEPTION 'Posted REVERSAL money_transaction "%" cannot reverse consumed advance credit line "%" (active_spent=%)',
                        p_tx_id, v_orig."id", v_line_net;
                END IF;
            END IF;
        END LOOP;

        SELECT "kind" INTO v_orig_tx_kind
        FROM public."money_transaction"
        WHERE "id" = v_reversal_of_id;

        IF v_orig_tx_kind IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind") THEN
            PERFORM 1
            FROM public."money_transaction" mt
            WHERE mt."id" IN (
                SELECT DISTINCT ml."transaction_id"
                FROM public."money_allocation" ma
                JOIN public."money_line" ml
                  ON ml."id" = ma."receivable_line_id" OR ml."id" = ma."settlement_line_id"
                WHERE ma."adjustment_transaction_id" = v_reversal_of_id
                  AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
            )
            ORDER BY mt."id" ASC
            FOR SHARE;

            FOR v_alloc_line IN
                SELECT DISTINCT "line_id", "is_receivable"
                FROM (
                    SELECT "receivable_line_id" AS "line_id", true AS "is_receivable"
                    FROM public."money_allocation"
                    WHERE "adjustment_transaction_id" = v_reversal_of_id
                      AND "action" = 'RELEASE'::"MoneyAllocationAction"
                    UNION ALL
                    SELECT "settlement_line_id" AS "line_id", false AS "is_receivable"
                    FROM public."money_allocation"
                    WHERE "adjustment_transaction_id" = v_reversal_of_id
                      AND "action" = 'RELEASE'::"MoneyAllocationAction"
                ) t
                ORDER BY "line_id" ASC, "is_receivable" DESC
            LOOP
                SELECT "amount_piastres", "transaction_id"
                INTO v_line_amount, v_line_parent_tx_id
                FROM public."money_line"
                WHERE "id" = v_alloc_line."line_id"
                FOR NO KEY UPDATE;

                IF EXISTS (
                    SELECT 1
                    FROM public."money_transaction" rev
                    WHERE rev."reversal_of_id" = v_line_parent_tx_id
                      AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                      AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                ) THEN
                    RAISE EXCEPTION 'Reversal of % (%) cannot restore allocation onto already-reversed transaction (%)',
                        v_orig_tx_kind, v_reversal_of_id, v_line_parent_tx_id;
                END IF;

                IF v_alloc_line."is_receivable" THEN
                    SELECT COALESCE(SUM(
                        CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres" ELSE -ma."amount_piastres" END
                    ), 0)::BIGINT
                    INTO v_line_net
                    FROM public."money_allocation" ma
                    LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
                    WHERE ma."receivable_line_id" = v_alloc_line."line_id"
                      AND NOT (
                          ma."action" = 'RELEASE'::"MoneyAllocationAction"
                          AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                          AND EXISTS (
                              SELECT 1
                              FROM public."money_transaction" rev
                              WHERE rev."reversal_of_id" = adj."id"
                                AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                                AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                          )
                      );

                    IF v_line_net < 0 OR v_line_net > v_line_amount THEN
                        RAISE EXCEPTION 'Reversal of % (%) restores allocations exceeding receivable_line_id (%) bounds (% > %)',
                            v_orig_tx_kind, v_reversal_of_id, v_alloc_line."line_id", v_line_net, v_line_amount;
                    END IF;
                ELSE
                    SELECT COALESCE(SUM(
                        CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres" ELSE -ma."amount_piastres" END
                    ), 0)::BIGINT
                    INTO v_line_net
                    FROM public."money_allocation" ma
                    LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
                    WHERE ma."settlement_line_id" = v_alloc_line."line_id"
                      AND NOT (
                          ma."action" = 'RELEASE'::"MoneyAllocationAction"
                          AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                          AND EXISTS (
                              SELECT 1
                              FROM public."money_transaction" rev
                              WHERE rev."reversal_of_id" = adj."id"
                                AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                                AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                          )
                      );

                    SELECT COALESCE(SUM(ml."amount_piastres"), 0)::BIGINT
                    INTO v_line_refunded
                    FROM public."money_line" ml
                    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
                    WHERE ml."original_line_id" = v_alloc_line."line_id"
                      AND ml."side" = 'DEBIT'::"MoneyLineSide"
                      AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
                      AND mt."kind" = 'REFUND'::"MoneyTransactionKind"
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public."money_transaction" rev
                          WHERE rev."reversal_of_id" = mt."id"
                            AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                            AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                      );

                    SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
                    INTO v_line_reclassified
                    FROM public."money_allocation" ma
                    JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
                    WHERE ma."settlement_line_id" = v_alloc_line."line_id"
                      AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
                      AND adj."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
                      AND adj."status" = 'POSTED'::"MoneyTransactionStatus"
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public."money_transaction" rev
                          WHERE rev."reversal_of_id" = adj."id"
                            AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                            AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                      );

                    IF v_line_net < 0 OR (v_line_net + v_line_refunded + v_line_reclassified) > v_line_amount THEN
                        RAISE EXCEPTION 'Reversal of % (%) restores allocations exceeding settlement_line_id (%) bounds (% + % + % > %)',
                            v_orig_tx_kind, v_reversal_of_id, v_alloc_line."line_id", v_line_net, v_line_refunded, v_line_reclassified, v_line_amount;
                    END IF;
                END IF;
            END LOOP;
        END IF;
    END IF;

    IF v_kind = 'REFUND'::"MoneyTransactionKind" THEN
        IF v_refund_of_id IS NULL THEN
            RAISE EXCEPTION 'Posted REFUND money_transaction "%" must specify refund_of_id', p_tx_id;
        END IF;

        SELECT
            COUNT(*) FILTER (WHERE ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide" AND ml."original_line_id" IS NULL)::INTEGER,
            COUNT(*) FILTER (WHERE ma."type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType", 'CLIENT_ADVANCE'::"MoneyAccountType") AND ml."side" = 'DEBIT'::"MoneyLineSide" AND ml."original_line_id" IS NOT NULL)::INTEGER
        INTO v_cash_credit_count, v_non_cash_debit_count
        FROM public."money_line" ml
        JOIN public."money_account" ma ON ma."id" = ml."account_id"
        WHERE ml."transaction_id" = p_tx_id;

        IF v_cash_credit_count < 1 OR v_non_cash_debit_count < 1 THEN
            RAISE EXCEPTION 'Posted REFUND money_transaction "%" must include at least one CASH_CLEARING CREDIT and one non-cash DEBIT line', p_tx_id;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND (
                  (ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND (ml."side" <> 'CREDIT'::"MoneyLineSide" OR ml."original_line_id" IS NOT NULL))
                  OR (ma."type" <> 'CASH_CLEARING'::"MoneyAccountType" AND (
                      ma."type" NOT IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType", 'CLIENT_ADVANCE'::"MoneyAccountType")
                      OR ml."side" <> 'DEBIT'::"MoneyLineSide"
                      OR ml."original_line_id" IS NULL
                  ))
              )
        ) THEN
            RAISE EXCEPTION 'Posted REFUND money_transaction "%" contains invalid line account, side, or original_line_id', p_tx_id;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = p_tx_id
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."money_line" ml
                  WHERE ml."transaction_id" = p_tx_id
                    AND ml."side" = 'DEBIT'::"MoneyLineSide"
                    AND ml."original_line_id" = ma."settlement_line_id"
              )
        ) THEN
            RAISE EXCEPTION 'Posted REFUND "%" contains RELEASE allocation targeting a line not refunded by this transaction', p_tx_id;
        END IF;

        FOR v_orig IN
            SELECT DISTINCT ml."original_line_id"
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ml."original_line_id" IS NOT NULL
              AND ma."type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType")
            ORDER BY ml."original_line_id" ASC
        LOOP
            SELECT "amount_piastres"
            INTO v_line_net
            FROM public."money_line"
            WHERE "id" = v_orig."original_line_id"
            FOR NO KEY UPDATE;

            SELECT COALESCE(SUM(ml."amount_piastres"), 0)::BIGINT
            INTO v_this_tx_line_debit
            FROM public."money_line" ml
            WHERE ml."transaction_id" = p_tx_id
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND ml."original_line_id" = v_orig."original_line_id";

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_this_tx_release_sum
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = p_tx_id
              AND ma."settlement_line_id" = v_orig."original_line_id"
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction";

            IF v_this_tx_release_sum > v_this_tx_line_debit THEN
                RAISE EXCEPTION 'Posted REFUND "%" releases (%) exceeding its own DEBIT amount (%) on original line "%"',
                    p_tx_id, v_this_tx_release_sum, v_this_tx_line_debit, v_orig."original_line_id";
            END IF;

            SELECT COALESCE(SUM(ml."amount_piastres"), 0)::BIGINT
            INTO v_refunded_line_sum
            FROM public."money_line" ml
            JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
            WHERE ml."original_line_id" = v_orig."original_line_id"
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND mt."status" = 'POSTED'::"MoneyTransactionStatus"
              AND mt."kind" = 'REFUND'::"MoneyTransactionKind"
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = mt."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              );

            SELECT COALESCE(SUM(
                CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres" ELSE -ma."amount_piastres" END
            ), 0)::BIGINT
            INTO v_allocated_line_sum
            FROM public."money_allocation" ma
            LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
            WHERE ma."settlement_line_id" = v_orig."original_line_id"
              AND NOT (
                  ma."action" = 'RELEASE'::"MoneyAllocationAction"
                  AND adj."kind" IN ('REFUND'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
                  AND EXISTS (
                      SELECT 1
                      FROM public."money_transaction" rev
                      WHERE rev."reversal_of_id" = adj."id"
                        AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                        AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
                  )
              );

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_reclassified_line_sum
            FROM public."money_allocation" ma
            JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
            WHERE ma."settlement_line_id" = v_orig."original_line_id"
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
              AND adj."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
              AND adj."status" = 'POSTED'::"MoneyTransactionStatus"
              AND NOT EXISTS (
                  SELECT 1
                  FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = adj."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              );

            IF v_refunded_line_sum + v_allocated_line_sum + v_reclassified_line_sum > v_line_net THEN
                RAISE EXCEPTION 'Posted REFUND "%" exceeds remaining unallocated balance on original line "%" (refunded=%, allocated=%, reclassified=%, line_amount=%)',
                    p_tx_id, v_orig."original_line_id", v_refunded_line_sum, v_allocated_line_sum, v_reclassified_line_sum, v_line_net;
            END IF;
        END LOOP;
    END IF;
END;
$$;
