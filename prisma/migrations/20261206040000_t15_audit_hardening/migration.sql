-- T15 Audit Hardening: Reversal/Adjustment/Refund/Bounds PostgreSQL Integrity Guards

-- 1. Update trg_money_transaction_reversal_guard: block reversing a transaction with active FEE_ADJUSTMENT RELEASE
CREATE OR REPLACE FUNCTION public.trg_money_transaction_reversal_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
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

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_allocation" ma ON ma."settlement_line_id" = ml."id"
            JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
            WHERE ml."transaction_id" = NEW."reversal_of_id"
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction"
              AND adj."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind"
              AND adj."status" = 'POSTED'::"MoneyTransactionStatus"
              AND adj."id" <> NEW."id"
              AND NOT EXISTS (
                  SELECT 1 FROM public."money_transaction" rev
                  WHERE rev."reversal_of_id" = adj."id"
                    AND rev."kind" = 'REVERSAL'::"MoneyTransactionKind"
                    AND rev."status" = 'POSTED'::"MoneyTransactionStatus"
              )
        ) THEN
            RAISE EXCEPTION 'Cannot reverse money_transaction (%) that has an active FEE_ADJUSTMENT reclassification', NEW."reversal_of_id";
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

-- 2. Update trg_money_allocation_integrity: ignore RELEASE rows from reversed REFUND or FEE_ADJUSTMENT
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
           AND v_adj."reversal_of_id" IS DISTINCT FROM v_settle."transaction_id" THEN
            RAISE EXCEPTION 'money_allocation RELEASE REVERSAL adjustment_transaction_id (%) must reverse settlement transaction (%)',
                NEW."adjustment_transaction_id", v_settle."transaction_id";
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

-- 3. Update trg_money_allocation_bounds: exclude reversed FEE_ADJUSTMENT RELEASEs and account for active reclassified amounts
CREATE OR REPLACE FUNCTION public.trg_money_allocation_bounds()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_line RECORD;
    v_recv_amount BIGINT;
    v_settle_amount BIGINT;
    v_recv_net BIGINT;
    v_settle_net BIGINT;
    v_settle_refunded BIGINT;
    v_settle_reclassified BIGINT;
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
        CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres"
             ELSE -ma."amount_piastres"
        END
    ), 0)::BIGINT
    INTO v_recv_net
    FROM public."money_allocation" ma
    LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
    WHERE ma."receivable_line_id" = NEW."receivable_line_id"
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

    IF v_recv_net < 0 OR v_recv_net > v_recv_amount THEN
        RAISE EXCEPTION 'Net allocation (%) for receivable_line_id (%) is out of bounds [0, %]',
            v_recv_net, NEW."receivable_line_id", v_recv_amount;
    END IF;

    SELECT COALESCE(SUM(
        CASE WHEN ma."action" = 'APPLY'::"MoneyAllocationAction" THEN ma."amount_piastres"
             ELSE -ma."amount_piastres"
        END
    ), 0)::BIGINT
    INTO v_settle_net
    FROM public."money_allocation" ma
    LEFT JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
    WHERE ma."settlement_line_id" = NEW."settlement_line_id"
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
    INTO v_settle_refunded
    FROM public."money_line" ml
    JOIN public."money_transaction" mt ON mt."id" = ml."transaction_id"
    WHERE ml."original_line_id" = NEW."settlement_line_id"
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
    INTO v_settle_reclassified
    FROM public."money_allocation" ma
    JOIN public."money_transaction" adj ON adj."id" = ma."adjustment_transaction_id"
    WHERE ma."settlement_line_id" = NEW."settlement_line_id"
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

    IF v_settle_net < 0 OR (v_settle_net + v_settle_refunded + v_settle_reclassified) > v_settle_amount THEN
        RAISE EXCEPTION 'Net allocation (%) + unreversed refunds (%) + active reclassifications (%) for settlement_line_id (%) is out of bounds [0, %]',
            v_settle_net, v_settle_refunded, v_settle_reclassified, NEW."settlement_line_id", v_settle_amount;
    END IF;

    RETURN NULL;
END;
$$;

-- 4. Update trg_assert_posted_transaction_balanced: preserve all T15c checks, exclude reversed FEE_ADJUSTMENT RELEASEs, and include active reclassified total in REFUND cap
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
    v_orig RECORD;
    v_orig_tx_kind "MoneyTransactionKind";
    v_refunded_line_sum BIGINT;
    v_allocated_line_sum BIGINT;
    v_reclassified_line_sum BIGINT;
    v_line_net BIGINT;
    v_alloc_line RECORD;
    v_line_amount BIGINT;
    v_line_refunded BIGINT;
    v_line_reclassified BIGINT;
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
        IF NOT EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" = 'OPENING_BRIDGE'::"MoneyAccountType"
        ) THEN
            RAISE EXCEPTION 'Posted OPENING_BALANCE money_transaction "%" must include at least one OPENING_BRIDGE balancing line',
                p_tx_id;
        END IF;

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
                SELECT "amount_piastres" INTO v_line_amount
                FROM public."money_line"
                WHERE "id" = v_alloc_line."line_id"
                FOR NO KEY UPDATE;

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

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" <> 'CASH_CLEARING'::"MoneyAccountType"
              AND ml."original_line_id" IS NULL
        ) THEN
            RAISE EXCEPTION 'Posted REFUND money_transaction "%" non-cash lines must specify original_line_id', p_tx_id;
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
