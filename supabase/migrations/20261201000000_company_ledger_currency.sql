-- Let a company keep its ledger in a currency other than SEK.
--
-- A company outside Sweden (a Gibraltar or UK limited company that books in
-- USD) needs a per-company ledger currency: the debit and credit columns of its
-- journal lines are amounts in that currency, and every report, export and
-- import label follows the column instead of a SEK literal
-- (lib/currency/ledger-currency.ts).
--
-- companies.ledger_currency is ISO 4217. It defaults to 'SEK' so every existing
-- company is unaffected. NOT NULL with a constant DEFAULT fills every existing
-- row without a table rewrite. The CHECK is the shape of an ISO 4217 code, not
-- a list of codes: the table of valid codes changes over time and the
-- application validates the user's choice.
--
-- No FX conversion happens anywhere: the currency is a label for the amounts
-- the ledger already holds, so it must never change once there is something to
-- relabel. The trigger below refuses the change as soon as the company has a
-- journal entry (any status), an invoice or a supplier invoice, for every
-- caller (the settings route, an admin statement, a script).
--
-- Idempotent: safe to re-run, and safe on a database that already carries the
-- column from the upstream lineage (migration 20261016006000, SEK-only CHECK).

-- companies is read on nearly every request: never queue behind a long
-- transaction holding a lock on it. Fail the migration job instead and retry.
SELECT set_config('lock_timeout', '5s', true);

ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS ledger_currency text NOT NULL DEFAULT 'SEK';

ALTER TABLE public.companies
  DROP CONSTRAINT IF EXISTS companies_ledger_currency_check;
ALTER TABLE public.companies
  ADD CONSTRAINT companies_ledger_currency_check CHECK (ledger_currency ~ '^[A-Z]{3}$');

COMMENT ON COLUMN public.companies.ledger_currency IS
  'ISO 4217 currency the ledger is kept in: the unit of journal_entry_lines.debit_amount / credit_amount. SEK by default; changeable only while the company has no journal entry, invoice or supplier invoice.';

CREATE OR REPLACE FUNCTION public.companies_ledger_currency_locked_by_books()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.journal_entries WHERE company_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.invoices WHERE company_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.supplier_invoices WHERE company_id = OLD.id) THEN
    RAISE EXCEPTION 'LEDGER_CURRENCY_LOCKED: the ledger currency of a company with bookkeeping cannot change; it would relabel every amount in the books'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.companies_ledger_currency_locked_by_books() IS
  'BEFORE UPDATE OF ledger_currency on companies: refuses a change once the company has a journal entry, an invoice or a supplier invoice.';

DROP TRIGGER IF EXISTS companies_ledger_currency_locked_by_books ON public.companies;
CREATE TRIGGER companies_ledger_currency_locked_by_books
  BEFORE UPDATE OF ledger_currency ON public.companies
  FOR EACH ROW
  WHEN (OLD.ledger_currency IS DISTINCT FROM NEW.ledger_currency)
  EXECUTE FUNCTION public.companies_ledger_currency_locked_by_books();

NOTIFY pgrst, 'reload schema';
