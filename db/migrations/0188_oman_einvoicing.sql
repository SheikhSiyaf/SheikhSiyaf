-- 0188 Oman e-invoicing (Fawtara, PINT OM): settings and tracking. NEW TABLES AND FUNCTIONS ONLY. Nothing that exists is altered:
-- not einvoice_settings, einvoice_devices, einvoices or any ZATCA function, trigger or policy, and no company changes. A Saudi company
-- cannot switch Oman on (a trigger refuses it), so for every existing company this migration changes nothing at all.
--   * oman_einvoice_settings: per company, set by the company's Administrator: on or off, the seller UUID, the Peppol id, the provider and
--     its mode. Only the built-in test provider exists today, so only 'test' mode can be chosen until a real provider is connected.
--   * oman_einvoices: what was handed to the provider for an issued invoice or credit note (one row per document, kept for good), or a
--     private TEST invoice sent by the Administrator (no document, never counted for billing).
--   * oman_counts / oman_usage: numbers only, for the Administrator, who (as with ZATCA, 0171) does not see the invoices themselves.

CREATE TABLE oman_einvoice_settings (
  company_id    uuid PRIMARY KEY REFERENCES companies(id),
  enabled       boolean NOT NULL DEFAULT false,
  seller_uuid   uuid,
  peppol_scheme text CHECK (peppol_scheme IS NULL OR peppol_scheme ~ '^[0-9A-Za-z:]{1,20}$'),
  peppol_id     text CHECK (peppol_id IS NULL OR peppol_id ~ '^[0-9A-Za-z._-]{1,60}$'),
  -- the first day an invoice is sent; invoices before it (migrated, or issued before go-live) are never sent
  start_date    date,
  provider      text NOT NULL DEFAULT 'test' CHECK (provider IN ('test')),
  mode          text NOT NULL DEFAULT 'test' CHECK (mode IN ('test', 'sandbox', 'production')),
  updated_by    uuid DEFAULT app_user_id() REFERENCES users(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT oman_test_provider_is_test_mode CHECK (provider <> 'test' OR mode = 'test'),
  CONSTRAINT oman_peppol_pair CHECK ((peppol_scheme IS NULL) = (peppol_id IS NULL))
);
CREATE FUNCTION before_oman_settings_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.enabled AND (SELECT country FROM companies WHERE id = NEW.company_id) <> 'OM' THEN
    RAISE EXCEPTION 'Oman e-invoicing is only for companies in Oman.';
  END IF;
  IF NEW.seller_uuid IS NOT NULL AND substr(NEW.seller_uuid::text, 15, 1) NOT IN ('4', '5') THEN
    RAISE EXCEPTION 'The seller UUID must be a version 4 or 5 UUID.';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER oman_settings_before_change BEFORE INSERT OR UPDATE ON oman_einvoice_settings FOR EACH ROW EXECUTE FUNCTION before_oman_settings_change();
CREATE TRIGGER oman_settings_audit AFTER INSERT OR UPDATE OR DELETE ON oman_einvoice_settings FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE oman_einvoice_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY oman_settings_read   ON oman_einvoice_settings FOR SELECT USING (company_id = ANY (app_company_ids()) OR app_company_admin(company_id));
CREATE POLICY oman_settings_insert ON oman_einvoice_settings FOR INSERT WITH CHECK (app_is_company_admin(company_id) OR app_company_admin(company_id));
CREATE POLICY oman_settings_update ON oman_einvoice_settings FOR UPDATE USING (app_is_company_admin(company_id) OR app_company_admin(company_id))
  WITH CHECK (app_is_company_admin(company_id) OR app_company_admin(company_id));
GRANT SELECT, INSERT, UPDATE ON oman_einvoice_settings TO nusuh_app;

CREATE TABLE oman_einvoices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      uuid NOT NULL REFERENCES companies(id),
  document_id     uuid REFERENCES documents(id),
  is_test         boolean NOT NULL DEFAULT false,
  number          text NOT NULL,
  uuid            uuid NOT NULL,
  doc_type        text NOT NULL CHECK (doc_type IN ('invoice', 'credit_note')),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'unreachable')),
  provider        text NOT NULL,
  mode            text NOT NULL CHECK (mode IN ('test', 'sandbox', 'production')),
  provider_ref    text,
  attempts        int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz,
  last_error      text,
  findings        jsonb NOT NULL DEFAULT '[]'::jsonb,
  messages        jsonb NOT NULL DEFAULT '[]'::jsonb,
  xml             text NOT NULL,
  submitted_at    timestamptz,
  created_by      uuid DEFAULT app_user_id() REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT oman_einvoice_test_has_no_document CHECK ((document_id IS NULL) = is_test),
  UNIQUE (company_id, uuid)
);
CREATE UNIQUE INDEX oman_einvoices_document ON oman_einvoices (document_id) WHERE document_id IS NOT NULL;
CREATE INDEX oman_einvoices_company ON oman_einvoices (company_id, created_at DESC);
CREATE INDEX oman_einvoices_due ON oman_einvoices (company_id, next_attempt_at) WHERE status IN ('pending', 'unreachable');
-- Never deleted; what identifies the invoice never changes, and its file is fixed once the provider accepted it (until then a corrected file may be re-sent).
CREATE FUNCTION before_oman_einvoice_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'An Oman e-invoice record cannot be deleted.'; END IF;
  IF NEW.company_id <> OLD.company_id OR NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.is_test <> OLD.is_test OR NEW.number <> OLD.number
     OR NEW.uuid <> OLD.uuid OR NEW.doc_type <> OLD.doc_type THEN
    RAISE EXCEPTION 'What identifies an Oman e-invoice cannot be changed.';
  END IF;
  IF OLD.status = 'accepted' AND NEW.xml <> OLD.xml THEN RAISE EXCEPTION 'The file of an accepted Oman e-invoice cannot be changed.'; END IF;
  IF OLD.status = 'accepted' AND NEW.status <> 'accepted' THEN RAISE EXCEPTION 'An accepted Oman e-invoice stays accepted.'; END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER oman_einvoices_before_change BEFORE UPDATE OR DELETE ON oman_einvoices FOR EACH ROW EXECUTE FUNCTION before_oman_einvoice_change();
CREATE TRIGGER oman_einvoices_audit AFTER INSERT OR UPDATE OR DELETE ON oman_einvoices FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE oman_einvoices ENABLE ROW LEVEL SECURITY;
-- The books team (those who post) reads, sends and retries the invoices; the Administrator reads and writes only the private test invoices.
CREATE POLICY oman_einvoices_read   ON oman_einvoices FOR SELECT USING (company_id = ANY (app_company_ids()) OR (is_test AND app_company_admin(company_id)));
CREATE POLICY oman_einvoices_insert ON oman_einvoices FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()) OR (is_test AND app_company_admin(company_id)));
CREATE POLICY oman_einvoices_update ON oman_einvoices FOR UPDATE USING (app_has_role(company_id, posting_roles()) OR (is_test AND app_company_admin(company_id)))
  WITH CHECK (app_has_role(company_id, posting_roles()) OR (is_test AND app_company_admin(company_id)));
GRANT SELECT, INSERT, UPDATE ON oman_einvoices TO nusuh_app;

-- Numbers only, for everyone on the company and for its Administrator (who does not see the invoices, 0171).
CREATE FUNCTION oman_counts(p_company uuid) RETURNS TABLE (status text, n int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT e.status, count(*)::int FROM oman_einvoices e
  WHERE e.company_id = p_company AND NOT e.is_test AND (p_company = ANY (app_company_ids()) OR app_company_admin(p_company))
  GROUP BY e.status
$$;
-- The pay-as-you-use count: invoices the provider ACCEPTED, per month and mode. Test invoices are not counted.
CREATE FUNCTION oman_usage(p_company uuid) RETURNS TABLE (month text, mode text, n int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT to_char(e.submitted_at AT TIME ZONE 'Asia/Muscat', 'YYYY-MM'), e.mode, count(*)::int FROM oman_einvoices e
  WHERE e.company_id = p_company AND NOT e.is_test AND e.status = 'accepted' AND e.submitted_at IS NOT NULL
    AND (p_company = ANY (app_company_ids()) OR app_company_admin(p_company))
  GROUP BY 1, 2 ORDER BY 1 DESC, 2
$$;
REVOKE ALL ON FUNCTION oman_counts(uuid), oman_usage(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION oman_counts(uuid), oman_usage(uuid) TO nusuh_app;
