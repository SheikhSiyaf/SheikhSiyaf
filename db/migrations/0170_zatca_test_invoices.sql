-- ZATCA: (1) the certificate that stamps invoices when ZATCA's production certificate is not for the device's own key (the developer-portal sandbox hands
-- out one fixed sample certificate, which made every simplified (B2C) invoice fail with publicKey_QRCODE_INVALID), and (2) a private log of the TEST invoices
-- an Administrator sends from the E-invoicing page while the company's device is in simulation. A test invoice is never a document: it has no number
-- in the books, no ledger entry, no customer balance and no VAT or report figure. The log keeps what was sent and what ZATCA answered, nothing else.

-- 1. Only the developer-portal sandbox ever fills this; for simulation and production the production certificate must carry the device's key (checked in code),
--    and this stays empty. Invoices are stamped with it when it is set, and with the production certificate otherwise.
ALTER TABLE einvoice_devices ADD COLUMN stamp_certificate text;

-- 2. The test log. Its own chain (icv/pih) so a test never moves the device's real counter.
CREATE TABLE einvoice_test_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL REFERENCES companies(id),
  device_id     uuid NOT NULL REFERENCES einvoice_devices(id),
  environment   text NOT NULL CHECK (environment IN ('sandbox', 'simulation')),
  kind          text NOT NULL CHECK (kind IN ('standard', 'simplified')),
  doc_type      text NOT NULL CHECK (doc_type IN ('invoice', 'credit_note', 'debit_note')),
  number        text NOT NULL,
  icv           bigint NOT NULL CHECK (icv >= 1),
  invoice_hash  text NOT NULL,
  outcome       text NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'unreachable', 'clearance_off')),
  http_status   int,
  warnings      jsonb NOT NULL DEFAULT '[]'::jsonb,
  errors        jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary       text NOT NULL,
  created_by    uuid DEFAULT app_user_id() REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (device_id, icv)
);
CREATE INDEX einvoice_test_runs_company ON einvoice_test_runs (company_id, created_at DESC);
CREATE TRIGGER einvoice_test_runs_audit AFTER INSERT OR UPDATE OR DELETE ON einvoice_test_runs FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER einvoice_test_runs_no_change BEFORE UPDATE OR DELETE ON einvoice_test_runs FOR EACH ROW EXECUTE FUNCTION forbid_change();
ALTER TABLE einvoice_test_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY einvoice_test_runs_read ON einvoice_test_runs FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY einvoice_test_runs_insert ON einvoice_test_runs FOR INSERT WITH CHECK (app_is_company_admin(company_id));
GRANT SELECT, INSERT ON einvoice_test_runs TO nusuh_app;
