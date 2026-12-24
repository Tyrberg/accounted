-- The separate recipients one invoice send was meant to reach.
--
-- Each separate email is its own invoice_deliveries row, but that row only
-- learns its address when the payload is captured. An email that fails before
-- that (the reservation or the capture fails, or the request dies half way
-- through a list of up to 20) leaves nothing that says the address was ever
-- meant to get the invoice, so a retry could not tell "a payer who never got
-- it" from "a new address". This table records the plan once, before the
-- first separate email, and the retry path on an issued invoice accepts only
-- addresses found here (or on an earlier separate delivery row). The outcome
-- per recipient stays in invoice_deliveries; this table holds no status.
--
-- pg-test: covered-by lib/invoices/__tests__/invoice-separate-deliveries.pg.test.ts

CREATE TABLE public.invoice_separate_recipients (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  company_id  uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  invoice_id  uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  address     text NOT NULL CHECK (char_length(btrim(address)) BETWEEN 3 AND 254),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX idx_invoice_separate_recipients_invoice_address
  ON public.invoice_separate_recipients (invoice_id, lower(btrim(address)));
CREATE INDEX idx_invoice_separate_recipients_company
  ON public.invoice_separate_recipients (company_id);

ALTER TABLE public.invoice_separate_recipients ENABLE ROW LEVEL SECURITY;

-- Members may read their company's plan (the same addresses are on the
-- customer card). Nobody writes directly: only the service RPC below.
CREATE POLICY invoice_separate_recipients_select
  ON public.invoice_separate_recipients
  FOR SELECT
  USING (company_id IN (SELECT public.user_company_ids()));

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.invoice_separate_recipients
  FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.invoice_separate_recipients IS
  'Separate invoice recipients one send planned to reach (one row per invoice and address). Outcomes live in invoice_deliveries.';

-- Record the plan. Re-authorizes the actor like every invoice delivery RPC
-- and scopes the invoice to the company, so the service-role transport is
-- not trusted with the tenant. Idempotent: an address already recorded for
-- the invoice is left as it is. Returns how many addresses are recorded for
-- the invoice after the call among the ones passed.
CREATE OR REPLACE FUNCTION public.record_invoice_separate_recipients(
  p_company_id uuid,
  p_invoice_id uuid,
  p_actor_user_id uuid,
  p_addresses text[]
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id uuid;
  recorded integer;
BEGIN
  actor_id := public.authorize_invoice_delivery_service_actor(
    p_company_id,
    p_actor_user_id
  );

  IF NOT EXISTS (
    SELECT 1 FROM public.invoices i
    WHERE i.id = p_invoice_id AND i.company_id = p_company_id
  ) THEN
    RAISE EXCEPTION 'invoice not found for separate recipients'
      USING ERRCODE = 'P0002';
  END IF;

  IF cardinality(COALESCE(p_addresses, '{}'::text[])) > 20 THEN
    RAISE EXCEPTION 'at most 20 separate recipients per invoice send'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.invoice_separate_recipients (company_id, user_id, invoice_id, address)
  SELECT p_company_id, actor_id, p_invoice_id, btrim(a.address)
  FROM unnest(COALESCE(p_addresses, '{}'::text[])) AS a(address)
  WHERE btrim(a.address) <> ''
  ON CONFLICT (invoice_id, lower(btrim(address))) DO NOTHING;

  SELECT count(*) INTO recorded
  FROM public.invoice_separate_recipients r
  WHERE r.invoice_id = p_invoice_id
    AND r.company_id = p_company_id
    AND lower(btrim(r.address)) IN (
      SELECT lower(btrim(a.address)) FROM unnest(COALESCE(p_addresses, '{}'::text[])) AS a(address)
    );
  RETURN recorded;
END;
$$;

REVOKE ALL ON FUNCTION public.record_invoice_separate_recipients(uuid, uuid, uuid, text[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_invoice_separate_recipients(uuid, uuid, uuid, text[])
  TO service_role;

NOTIFY pgrst, 'reload schema';
