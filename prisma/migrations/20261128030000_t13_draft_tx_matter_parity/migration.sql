-- Enforce matter_id parity when updating a DRAFT money_transaction.matter_id (or posting in the same UPDATE)
CREATE OR REPLACE FUNCTION public.trg_money_transaction_matter_parity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_catalog
AS $$
DECLARE
    v_line_matter_id TEXT;
BEGIN
    IF NEW."matter_id" IS NOT NULL THEN
        SELECT ml."matter_id"
        INTO v_line_matter_id
        FROM public."money_line" ml
        WHERE ml."transaction_id" = NEW."id"
          AND ml."matter_id" IS NOT NULL
          AND ml."matter_id" IS DISTINCT FROM NEW."matter_id"
        LIMIT 1;

        IF FOUND THEN
            RAISE EXCEPTION 'money_transaction matter_id (%) does not match existing money_line matter_id (%)',
                NEW."matter_id", v_line_matter_id;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_money_transaction_matter_parity ON public."money_transaction";

CREATE TRIGGER trg_money_transaction_matter_parity
    BEFORE UPDATE OF "matter_id" ON public."money_transaction"
    FOR EACH ROW
    EXECUTE FUNCTION public.trg_money_transaction_matter_parity();
