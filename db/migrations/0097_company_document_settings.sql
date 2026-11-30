-- 0097 Company settings for documents: the logo, the address in parts, the accent colour, the "Created with Nusuh Books" line, the defaults
-- for each document type (payment terms, notes in English and Arabic, paper size) and the company's own bank details for its invoices.
-- Only the company administrator changes any of it (app_is_company_admin, 0095); everyone on the company reads it; the platform owner reads none of it.
--   company_branding: one row per company: accent colour, made-with line on or off, and the address parts a tax invoice needs (building number,
--     street, district, postal code, additional number). companies.address and city stay as they are.
--   company_logos / company_logo_files: the logo. The details (type, size, width, height, a hash of the bytes, who and when) are audited; the
--     bytes are kept apart so the audit log never copies a picture. PNG or JPEG only, up to 2 MB as sent, resized by the server to at most 600 px
--     wide. Never public: served only to signed-in people of the company.
--   company_document_settings: per document type: default payment terms (days), default notes in English and Arabic, paper size (A4, or 80 mm for the
--     simplified tax invoice only).
--   company_bank_details: the company's bank for its own invoices and statements (not the platform's subscription bank).

CREATE TABLE company_branding (
  company_id        uuid PRIMARY KEY REFERENCES companies(id),
  accent_color      text NOT NULL DEFAULT '#0F766E' CHECK (accent_color ~ '^#[0-9A-F]{6}$'),
  show_made_with    boolean NOT NULL DEFAULT true,
  building_number   text CHECK (building_number IS NULL OR length(building_number) <= 20),
  street            text CHECK (street IS NULL OR length(street) <= 120),
  district          text CHECK (district IS NULL OR length(district) <= 120),
  postal_code       text CHECK (postal_code IS NULL OR length(postal_code) <= 20),
  additional_number text CHECK (additional_number IS NULL OR length(additional_number) <= 20),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE company_logos (
  company_id    uuid PRIMARY KEY REFERENCES companies(id),
  content_type  text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg')),
  width         int NOT NULL CHECK (width BETWEEN 1 AND 600),
  height        int NOT NULL CHECK (height BETWEEN 1 AND 4000),
  size_bytes    int NOT NULL CHECK (size_bytes BETWEEN 1 AND 2097152),
  sha256        text NOT NULL,
  updated_by    uuid REFERENCES users(id),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE company_logo_files (
  company_id    uuid PRIMARY KEY REFERENCES companies(id),
  data          bytea NOT NULL
);

CREATE TABLE company_document_settings (
  company_id          uuid NOT NULL REFERENCES companies(id),
  doc_type            text NOT NULL CHECK (doc_type IN ('tax_invoice', 'quotation', 'simplified_invoice', 'credit_note', 'debit_note', 'payment_receipt', 'statement', 'purchase_order')),
  payment_terms_days  int CHECK (payment_terms_days IS NULL OR payment_terms_days BETWEEN 0 AND 365),
  notes_en            text CHECK (notes_en IS NULL OR length(notes_en) <= 2000),
  notes_ar            text CHECK (notes_ar IS NULL OR length(notes_ar) <= 2000),
  paper               text NOT NULL DEFAULT 'a4' CHECK (paper IN ('a4', '80mm')),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, doc_type),
  CHECK (paper = 'a4' OR doc_type = 'simplified_invoice')
);

CREATE TABLE company_bank_details (
  company_id    uuid PRIMARY KEY REFERENCES companies(id),
  bank_name     text CHECK (bank_name IS NULL OR length(bank_name) <= 120),
  account_name  text CHECK (account_name IS NULL OR length(account_name) <= 160),
  iban          text CHECK (iban IS NULL OR iban ~ '^[A-Z0-9]{15,34}$'),
  swift         text CHECK (swift IS NULL OR swift ~ '^[A-Z0-9]{8}([A-Z0-9]{3})?$'),
  show_on_documents boolean NOT NULL DEFAULT true,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- A row stays with its company; the logo's bytes belong to its details row.
CREATE FUNCTION before_company_setting() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION before_logo_file() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NOT EXISTS (SELECT 1 FROM company_logos WHERE company_id = NEW.company_id) THEN RAISE EXCEPTION 'Save the logo details first.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER company_logo_files_check BEFORE INSERT OR UPDATE ON company_logo_files FOR EACH ROW EXECUTE FUNCTION before_logo_file();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_branding', 'company_logos', 'company_document_settings', 'company_bank_details'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION before_company_setting()', t || '_check', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION audit_row()', t || '_audit', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['company_branding', 'company_logos', 'company_logo_files', 'company_document_settings', 'company_bank_details'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_is_company_admin(company_id))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_is_company_admin(company_id)) WITH CHECK (app_is_company_admin(company_id))', t || '_update', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
  END LOOP;
END $$;
-- removing the logo: the administrator, both rows
CREATE POLICY company_logos_delete ON company_logos FOR DELETE USING (app_is_company_admin(company_id));
CREATE POLICY company_logo_files_delete ON company_logo_files FOR DELETE USING (app_is_company_admin(company_id));
GRANT DELETE ON company_logos, company_logo_files TO nusuh_app;
