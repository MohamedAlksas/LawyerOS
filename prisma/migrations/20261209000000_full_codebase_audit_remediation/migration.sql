-- Full Codebase Audit Remediation:
-- 1. Add document.tags_normalized (backfilled + GIN indexed) for normalized Arabic tag search.
-- 2. Backfill proceeding.numberNormalized and proceeding.yearNormalized with full Arabic text normalization.
-- 3. Tighten Finance DB triggers:
--    - FEE_ADJUSTMENT account/side restrictions in trg_money_line_integrity and trg_money_transaction_matter_parity.
--    - Commit-time FEE_ADJUSTMENT (FEE_REDUCTION APPLY sum / RECLASSIFY_FEE_TO_ADVANCE RELEASE sum) and
--      CLIENT_ADVANCE DEBIT advance_application completeness in trg_assert_posted_transaction_balanced.
-- 4. Add cross-matter DB triggers on proceeding (parent hierarchy & cycle check), proceeding_party, and matter_authorization.

-- 1. Document tags_normalized column, backfill & GIN index
ALTER TABLE public."document"
  ADD COLUMN IF NOT EXISTS "tags_normalized" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE public."document" d
SET "tags_normalized" = COALESCE(
  (
    SELECT ARRAY_AGG(norm_tag)
    FROM (
      SELECT DISTINCT NULLIF(
        btrim(lower(regexp_replace(
          translate(
            regexp_replace(t, '[ً-ٰٟـ\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g'),
            '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ',
            '01234567890123456789ااااهييو'
          ),
          '[[:space:]]+',
          ' ',
          'g'
        ))),
        ''
      ) AS norm_tag
      FROM unnest(d."tags") AS t
    ) s
    WHERE norm_tag IS NOT NULL
  ),
  ARRAY[]::TEXT[]
)
WHERE COALESCE(array_length(d."tags", 1), 0) > 0;

CREATE INDEX IF NOT EXISTS "document_tags_normalized_gin_idx"
  ON public."document" USING GIN ("tags_normalized");

-- 2. Backfill proceeding.numberNormalized and proceeding.yearNormalized with full Arabic text normalization
UPDATE public."proceeding"
SET
  "numberNormalized" = CASE
    WHEN "numberText" IS NULL THEN NULL
    ELSE NULLIF(
      btrim(lower(regexp_replace(
        translate(
          regexp_replace("numberText", '[ً-ٰٟـ\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g'),
          '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ',
          '01234567890123456789ااااهييو'
        ),
        '[[:space:]]+',
        ' ',
        'g'
      ))),
      ''
    )
  END,
  "yearNormalized" = CASE
    WHEN "yearLabel" IS NULL THEN NULL
    ELSE NULLIF(
      btrim(lower(regexp_replace(
        translate(
          regexp_replace("yearLabel", '[ً-ٰٟـ\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]', '', 'g'),
          '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآٱةىئؤ',
          '01234567890123456789ااااهييو'
        ),
        '[[:space:]]+',
        ' ',
        'g'
      ))),
      ''
    )
  END
WHERE "numberText" IS NOT NULL OR "yearLabel" IS NOT NULL;

-- 3A. Harden trg_money_line_integrity for FEE_ADJUSTMENT account/side restrictions
CREATE OR REPLACE FUNCTION public.trg_money_line_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_acct RECORD;
    v_tx RECORD;
    v_orig_line RECORD;
    v_refund_orig_kind "MoneyTransactionKind";
BEGIN
    SELECT "matter_id", "client_matter_party_id", "type"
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

    IF v_tx."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind" THEN
        IF v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT money_line cannot target CASH_CLEARING (fee adjustments and reclassifications are non-cash)';
        END IF;
        IF v_acct."type" NOT IN (
            'FEE_BASIS'::"MoneyAccountType",
            'FEE_RECEIVABLE'::"MoneyAccountType",
            'CLIENT_ADVANCE'::"MoneyAccountType"
        ) THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT money_line has unsupported account type (%)', v_acct."type";
        END IF;
        IF v_acct."type" = 'FEE_BASIS'::"MoneyAccountType" AND NEW."side" <> 'DEBIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT FEE_BASIS money_line must be DEBIT';
        END IF;
        IF v_acct."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND NEW."side" <> 'CREDIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT CLIENT_ADVANCE money_line must be CREDIT';
        END IF;
    END IF;

    IF v_tx."kind" = 'OPENING_BALANCE'::"MoneyTransactionKind" THEN
        IF v_acct."type" IN ('CASH_CLEARING'::"MoneyAccountType", 'FEE_BASIS'::"MoneyAccountType") THEN
            RAISE EXCEPTION 'OPENING_BALANCE money_line cannot target CASH_CLEARING or FEE_BASIS';
        END IF;
        IF v_acct."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND NEW."side" <> 'DEBIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'OPENING_BALANCE FEE_RECEIVABLE money_line must be DEBIT';
        END IF;
        IF v_acct."type" = 'EXPENSE_RECEIVABLE'::"MoneyAccountType" AND NEW."side" <> 'DEBIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'OPENING_BALANCE EXPENSE_RECEIVABLE money_line must be DEBIT';
        END IF;
        IF v_acct."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND NEW."side" <> 'CREDIT'::"MoneyLineSide" THEN
            RAISE EXCEPTION 'OPENING_BALANCE CLIENT_ADVANCE money_line must be CREDIT';
        END IF;
        IF v_acct."type" NOT IN (
            'OPENING_BRIDGE'::"MoneyAccountType",
            'FEE_RECEIVABLE'::"MoneyAccountType",
            'EXPENSE_RECEIVABLE'::"MoneyAccountType",
            'CLIENT_ADVANCE'::"MoneyAccountType"
        ) THEN
            RAISE EXCEPTION 'OPENING_BALANCE money_line has unsupported account type (%)', v_acct."type";
        END IF;
    END IF;

    IF v_tx."kind" = 'REFUND'::"MoneyTransactionKind" THEN
        IF v_acct."type" = 'CASH_CLEARING'::"MoneyAccountType" THEN
            IF NEW."side" <> 'CREDIT'::"MoneyLineSide" OR NEW."original_line_id" IS NOT NULL THEN
                RAISE EXCEPTION 'REFUND CASH_CLEARING money_line must be CREDIT with NULL original_line_id';
            END IF;
        ELSE
            IF v_acct."type" NOT IN (
                'FEE_RECEIVABLE'::"MoneyAccountType",
                'EXPENSE_RECEIVABLE'::"MoneyAccountType",
                'CLIENT_ADVANCE'::"MoneyAccountType"
            ) THEN
                RAISE EXCEPTION 'REFUND non-cash money_line has unsupported account type (%)', v_acct."type";
            END IF;
            IF NEW."original_line_id" IS NULL OR NEW."side" <> 'DEBIT'::"MoneyLineSide" THEN
                RAISE EXCEPTION 'REFUND non-cash money_line must be DEBIT and specify original_line_id';
            END IF;
            SELECT "kind" INTO v_refund_orig_kind
            FROM public."money_transaction"
            WHERE "id" = v_tx."refund_of_id";
            IF v_refund_orig_kind IN ('OPENING_BALANCE'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind")
               AND v_acct."type" <> 'CLIENT_ADVANCE'::"MoneyAccountType" THEN
                RAISE EXCEPTION 'REFUND of % can only debit CLIENT_ADVANCE (got %)', v_refund_orig_kind, v_acct."type";
            END IF;
        END IF;
    END IF;

    IF v_tx."kind" = 'REVERSAL'::"MoneyTransactionKind"
       AND v_acct."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
       AND NEW."side" = 'DEBIT'::"MoneyLineSide"
       AND NEW."original_line_id" IS NULL THEN
        RAISE EXCEPTION 'REVERSAL CLIENT_ADVANCE DEBIT money_line must specify original_line_id';
    END IF;

    IF NEW."original_line_id" IS NOT NULL THEN
        IF v_tx."kind" NOT IN ('REVERSAL'::"MoneyTransactionKind", 'REFUND'::"MoneyTransactionKind") THEN
            RAISE EXCEPTION 'money_line original_line_id (%) is only allowed on REVERSAL or REFUND transactions (kind=%)',
                NEW."original_line_id", v_tx."kind";
        END IF;

        SELECT "id", "transaction_id", "account_id", "side", "amount_piastres"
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

        IF v_tx."kind" = 'REVERSAL'::"MoneyTransactionKind"
           AND v_orig_line."amount_piastres" IS DISTINCT FROM NEW."amount_piastres" THEN
            RAISE EXCEPTION 'REVERSAL money_line original_line_id (%) must have exact original amount_piastres (%)',
                NEW."original_line_id", v_orig_line."amount_piastres";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

-- 3B. Harden trg_money_transaction_matter_parity for FEE_ADJUSTMENT account/side restrictions
CREATE OR REPLACE FUNCTION public.trg_money_transaction_matter_parity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_refund_orig_kind "MoneyTransactionKind";
BEGIN
    IF NEW."matter_id" IS NOT NULL
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           WHERE ml."transaction_id" = NEW."id"
             AND ml."matter_id" IS NOT NULL
             AND ml."matter_id" IS DISTINCT FROM NEW."matter_id"
       ) THEN
        RAISE EXCEPTION 'money_transaction matter_id (%) does not match existing money_line matter_id',
            NEW."matter_id";
    END IF;

    IF NEW."kind" NOT IN ('REVERSAL'::"MoneyTransactionKind", 'REFUND'::"MoneyTransactionKind")
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           WHERE ml."transaction_id" = NEW."id"
             AND ml."original_line_id" IS NOT NULL
       ) THEN
        RAISE EXCEPTION 'money_transaction (%) of kind (%) cannot contain money_line with original_line_id',
            NEW."id", NEW."kind";
    END IF;

    IF NEW."kind" = 'FEE_ADJUSTMENT'::"MoneyTransactionKind" THEN
        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = NEW."id"
              AND ma."type" = 'CASH_CLEARING'::"MoneyAccountType"
        ) THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT money_transaction (%) cannot contain CASH_CLEARING money_line',
                NEW."id";
        END IF;
        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = NEW."id"
              AND (
                  ma."type" NOT IN (
                      'FEE_BASIS'::"MoneyAccountType",
                      'FEE_RECEIVABLE'::"MoneyAccountType",
                      'CLIENT_ADVANCE'::"MoneyAccountType"
                  )
                  OR (ma."type" = 'FEE_BASIS'::"MoneyAccountType" AND ml."side" <> 'DEBIT'::"MoneyLineSide")
                  OR (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" <> 'CREDIT'::"MoneyLineSide")
              )
        ) THEN
            RAISE EXCEPTION 'FEE_ADJUSTMENT money_transaction (%) contains invalid account type or side',
                NEW."id";
        END IF;
    END IF;

    IF NEW."kind" = 'OPENING_BALANCE'::"MoneyTransactionKind"
       AND EXISTS (
           SELECT 1
           FROM public."money_line" ml
           JOIN public."money_account" ma ON ma."id" = ml."account_id"
           WHERE ml."transaction_id" = NEW."id"
             AND (
                 ma."type" NOT IN (
                     'OPENING_BRIDGE'::"MoneyAccountType",
                     'FEE_RECEIVABLE'::"MoneyAccountType",
                     'EXPENSE_RECEIVABLE'::"MoneyAccountType",
                     'CLIENT_ADVANCE'::"MoneyAccountType"
                 )
                 OR (ma."type" IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType") AND ml."side" <> 'DEBIT'::"MoneyLineSide")
                 OR (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" <> 'CREDIT'::"MoneyLineSide")
             )
       ) THEN
        RAISE EXCEPTION 'OPENING_BALANCE money_transaction (%) contains invalid account type or side',
            NEW."id";
    END IF;

    IF NEW."kind" = 'REVERSAL'::"MoneyTransactionKind" THEN
        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = NEW."id"
              AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
              AND ml."original_line_id" IS NULL
        ) THEN
            RAISE EXCEPTION 'REVERSAL money_transaction (%) CLIENT_ADVANCE DEBIT money_line must specify original_line_id',
                NEW."id";
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_line" orig ON orig."id" = ml."original_line_id"
            WHERE ml."transaction_id" = NEW."id"
              AND ml."original_line_id" IS NOT NULL
              AND (
                  orig."transaction_id" IS DISTINCT FROM NEW."reversal_of_id"
                  OR orig."account_id" IS DISTINCT FROM ml."account_id"
                  OR orig."side" = ml."side"
                  OR orig."amount_piastres" IS DISTINCT FROM ml."amount_piastres"
              )
        ) THEN
            RAISE EXCEPTION 'REVERSAL money_transaction (%) contains money_line original_line_id mismatch',
                NEW."id";
        END IF;
    END IF;

    IF NEW."kind" = 'REFUND'::"MoneyTransactionKind" THEN
        SELECT "kind" INTO v_refund_orig_kind
        FROM public."money_transaction"
        WHERE "id" = NEW."refund_of_id";

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = NEW."id"
              AND (
                  (ma."type" = 'CASH_CLEARING'::"MoneyAccountType" AND (ml."side" <> 'CREDIT'::"MoneyLineSide" OR ml."original_line_id" IS NOT NULL))
                  OR (
                      ma."type" <> 'CASH_CLEARING'::"MoneyAccountType"
                      AND (
                          ma."type" NOT IN ('FEE_RECEIVABLE'::"MoneyAccountType", 'EXPENSE_RECEIVABLE'::"MoneyAccountType", 'CLIENT_ADVANCE'::"MoneyAccountType")
                          OR ml."side" <> 'DEBIT'::"MoneyLineSide"
                          OR ml."original_line_id" IS NULL
                          OR (v_refund_orig_kind IN ('OPENING_BALANCE'::"MoneyTransactionKind", 'FEE_ADJUSTMENT'::"MoneyTransactionKind") AND ma."type" <> 'CLIENT_ADVANCE'::"MoneyAccountType")
                      )
                  )
              )
        ) THEN
            RAISE EXCEPTION 'REFUND money_transaction (%) contains invalid line account, side, or original_line_id',
                NEW."id";
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_line" orig ON orig."id" = ml."original_line_id"
            WHERE ml."transaction_id" = NEW."id"
              AND ml."original_line_id" IS NOT NULL
              AND (
                  orig."transaction_id" IS DISTINCT FROM NEW."refund_of_id"
                  OR orig."account_id" IS DISTINCT FROM ml."account_id"
                  OR orig."side" = ml."side"
              )
        ) THEN
            RAISE EXCEPTION 'REFUND money_transaction (%) contains money_line original_line_id mismatch',
                NEW."id";
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

-- 3C. Harden trg_assert_posted_transaction_balanced for FEE_ADJUSTMENT shapes/allocations and CLIENT_ADVANCE DEBIT completeness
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
    v_adj_apply_sum BIGINT;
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
    v_adv_debit RECORD;
    v_adv_applied_sum BIGINT;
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
              AND (
                  ma."type" NOT IN (
                      'FEE_BASIS'::"MoneyAccountType",
                      'FEE_RECEIVABLE'::"MoneyAccountType",
                      'CLIENT_ADVANCE'::"MoneyAccountType"
                  )
                  OR (ma."type" = 'FEE_BASIS'::"MoneyAccountType" AND ml."side" <> 'DEBIT'::"MoneyLineSide")
                  OR (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" <> 'CREDIT'::"MoneyLineSide")
              )
        ) THEN
            RAISE EXCEPTION 'Posted FEE_ADJUSTMENT money_transaction "%" contains invalid account type or side', p_tx_id;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
              AND ml."side" = 'CREDIT'::"MoneyLineSide"
        ) THEN
            IF EXISTS (
                SELECT 1
                FROM public."money_line" ml
                JOIN public."money_account" ma ON ma."id" = ml."account_id"
                WHERE ml."transaction_id" = p_tx_id
                  AND NOT (
                      (ma."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                      OR (ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
                  )
            ) THEN
                RAISE EXCEPTION 'Posted RECLASSIFY_FEE_TO_ADVANCE money_transaction "%" must contain only FEE_RECEIVABLE DEBIT and CLIENT_ADVANCE CREDIT lines', p_tx_id;
            END IF;

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_adj_release_sum
            FROM public."money_allocation" ma
            WHERE ma."adjustment_transaction_id" = p_tx_id
              AND ma."action" = 'RELEASE'::"MoneyAllocationAction";

            IF v_adj_release_sum <> v_total THEN
                RAISE EXCEPTION 'Posted RECLASSIFY_FEE_TO_ADVANCE money_transaction "%" must release allocations equal to total_amount_piastres (released=%, total=%)',
                    p_tx_id, v_adj_release_sum, v_total;
            END IF;
        ELSE
            IF EXISTS (
                SELECT 1
                FROM public."money_line" ml
                JOIN public."money_account" ma ON ma."id" = ml."account_id"
                WHERE ml."transaction_id" = p_tx_id
                  AND NOT (
                      (ma."type" = 'FEE_BASIS'::"MoneyAccountType" AND ml."side" = 'DEBIT'::"MoneyLineSide")
                      OR (ma."type" = 'FEE_RECEIVABLE'::"MoneyAccountType" AND ml."side" = 'CREDIT'::"MoneyLineSide")
                  )
            ) THEN
                RAISE EXCEPTION 'Posted FEE_REDUCTION money_transaction "%" must contain only FEE_BASIS DEBIT and FEE_RECEIVABLE CREDIT lines', p_tx_id;
            END IF;

            SELECT COALESCE(SUM(ma."amount_piastres"), 0)::BIGINT
            INTO v_adj_apply_sum
            FROM public."money_allocation" ma
            JOIN public."money_line" ml ON ml."id" = ma."settlement_line_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."action" = 'APPLY'::"MoneyAllocationAction";

            IF v_adj_apply_sum <> v_total THEN
                RAISE EXCEPTION 'Posted FEE_REDUCTION money_transaction "%" must apply allocations equal to total_amount_piastres (applied=%, total=%)',
                    p_tx_id, v_adj_apply_sum, v_total;
            END IF;
        END IF;
    END IF;

    IF v_kind IN (
        'ADVANCE_SPEND'::"MoneyTransactionKind",
        'REIMBURSABLE_EXPENSE'::"MoneyTransactionKind",
        'ADVANCE_TO_FEE'::"MoneyTransactionKind"
    ) THEN
        FOR v_adv_debit IN
            SELECT ml."id", ml."amount_piastres"
            FROM public."money_line" ml
            JOIN public."money_account" ma ON ma."id" = ml."account_id"
            WHERE ml."transaction_id" = p_tx_id
              AND ma."type" = 'CLIENT_ADVANCE'::"MoneyAccountType"
              AND ml."side" = 'DEBIT'::"MoneyLineSide"
            ORDER BY ml."id" ASC
        LOOP
            SELECT COALESCE(SUM(aa."amount_piastres"), 0)::BIGINT
            INTO v_adv_applied_sum
            FROM public."advance_application" aa
            WHERE aa."advance_debit_line_id" = v_adv_debit."id"
              AND aa."reversal_of_id" IS NULL;

            IF v_adv_applied_sum <> v_adv_debit."amount_piastres" THEN
                RAISE EXCEPTION 'Posted % money_transaction "%" CLIENT_ADVANCE DEBIT line "%" must be fully matched by advance_application rows (applied=%, line_amount=%)',
                    v_kind, p_tx_id, v_adv_debit."id", v_adv_applied_sum, v_adv_debit."amount_piastres";
            END IF;
        END LOOP;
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

-- 4. Cross-matter DB triggers for proceeding, proceeding_party, and matter_authorization
CREATE OR REPLACE FUNCTION public.trg_proceeding_parent_integrity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_parent_matter_id TEXT;
    v_curr_id TEXT;
    v_depth INTEGER := 0;
BEGIN
    IF NEW."parentProceedingId" IS NULL THEN
        RETURN NEW;
    END IF;

    IF NEW."parentProceedingId" = NEW."id" THEN
        RAISE EXCEPTION 'proceeding (%) cannot reference itself as parentProceedingId', NEW."id";
    END IF;

    SELECT "matterId"
    INTO v_parent_matter_id
    FROM public."proceeding"
    WHERE "id" = NEW."parentProceedingId"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'proceeding references unknown parentProceedingId (%)', NEW."parentProceedingId";
    END IF;

    IF v_parent_matter_id IS DISTINCT FROM NEW."matterId" THEN
        RAISE EXCEPTION 'proceeding parentProceedingId (%) belongs to different matterId (%) vs (%)',
            NEW."parentProceedingId", v_parent_matter_id, NEW."matterId";
    END IF;

    v_curr_id := NEW."parentProceedingId";
    WHILE v_curr_id IS NOT NULL LOOP
        IF v_curr_id = NEW."id" THEN
            RAISE EXCEPTION 'proceeding (%) hierarchy cycle detected', NEW."id";
        END IF;
        v_depth := v_depth + 1;
        IF v_depth > 100 THEN
            RAISE EXCEPTION 'proceeding (%) hierarchy exceeds max depth 100', NEW."id";
        END IF;
        SELECT "parentProceedingId"
        INTO v_curr_id
        FROM public."proceeding"
        WHERE "id" = v_curr_id;
    END LOOP;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "proceeding_parent_integrity_tg" ON public."proceeding";
CREATE TRIGGER "proceeding_parent_integrity_tg"
    BEFORE INSERT OR UPDATE OF "matterId", "parentProceedingId"
    ON public."proceeding"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_proceeding_parent_integrity();

CREATE OR REPLACE FUNCTION public.trg_proceeding_party_matter_parity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_proc_matter_id TEXT;
    v_mp_matter_id TEXT;
BEGIN
    SELECT "matterId"
    INTO v_proc_matter_id
    FROM public."proceeding"
    WHERE "id" = NEW."proceedingId"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'proceeding_party references unknown proceedingId (%)', NEW."proceedingId";
    END IF;

    SELECT "matterId"
    INTO v_mp_matter_id
    FROM public."matter_party"
    WHERE "id" = NEW."matterPartyId"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'proceeding_party references unknown matterPartyId (%)', NEW."matterPartyId";
    END IF;

    IF v_proc_matter_id IS DISTINCT FROM v_mp_matter_id THEN
        RAISE EXCEPTION 'proceeding_party proceedingId (%) matter (%) does not match matterPartyId (%) matter (%)',
            NEW."proceedingId", v_proc_matter_id, NEW."matterPartyId", v_mp_matter_id;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "proceeding_party_matter_parity_tg" ON public."proceeding_party";
CREATE TRIGGER "proceeding_party_matter_parity_tg"
    BEFORE INSERT OR UPDATE OF "proceedingId", "matterPartyId"
    ON public."proceeding_party"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_proceeding_party_matter_parity();

CREATE OR REPLACE FUNCTION public.trg_matter_authorization_client_parity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_poa_party_id TEXT;
BEGIN
    SELECT "partyId"
    INTO v_poa_party_id
    FROM public."power_of_attorney"
    WHERE "id" = NEW."powerOfAttorneyId"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'matter_authorization references unknown powerOfAttorneyId (%)', NEW."powerOfAttorneyId";
    END IF;

    PERFORM 1
    FROM public."matter_party"
    WHERE "matterId" = NEW."matterId"
      AND "partyId" = v_poa_party_id
      AND "role" = 'CLIENT'::"MatterPartyRole"
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'matter_authorization powerOfAttorneyId (%) party (%) is not a CLIENT on matterId (%)',
            NEW."powerOfAttorneyId", v_poa_party_id, NEW."matterId";
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "matter_authorization_client_parity_tg" ON public."matter_authorization";
CREATE TRIGGER "matter_authorization_client_parity_tg"
    BEFORE INSERT OR UPDATE OF "matterId", "powerOfAttorneyId"
    ON public."matter_authorization"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_matter_authorization_client_parity();
