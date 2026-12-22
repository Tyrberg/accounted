-- Customer-level recipients who each receive the invoice as their own email.
-- A customer with several payers (co-tenants, partners) can have every
-- payer addressed directly instead of as a visible copy on one email: each
-- address gets a separate message with only that address in To and no CC or
-- BCC. An empty array means none, which is also the default.
ALTER TABLE public.customers
  ADD COLUMN invoice_email_separate_addresses text[] NOT NULL DEFAULT '{}'::text[];

ALTER TABLE public.customers
  ADD CONSTRAINT customers_invoice_email_separate_recipient_limit_check
    CHECK (cardinality(invoice_email_separate_addresses) <= 20);

COMMENT ON COLUMN public.customers.invoice_email_separate_addresses IS
  'Invoice recipients who each get their own email (only that address in To, no CC/BCC). Sent after the main invoice email, from the same send.';

NOTIFY pgrst, 'reload schema';
