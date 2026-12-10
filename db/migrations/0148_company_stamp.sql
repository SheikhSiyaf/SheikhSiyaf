-- 0148 The company's own stamp. The administrator uploads one stamp image (PNG or JPEG, kept like the logo: checked by its first bytes, resized by the
-- server, private to the company) and chooses, for each document type, whether it is printed. It prints at the foot of the document, in its own block, on
-- finished documents only (never a draft, never a voided one). It is a picture on the printed copy: no amount, no tax field and no part of the ZATCA XML
-- or its QR code reads it.
--   company_stamps / company_stamp_files: the details (audited, never the bytes) and the bytes, one stamp per company, with a size (small, medium, large).
--   company_document_settings.print_stamp: per document type, off until the administrator switches it on (and only while a stamp exists).

CREATE TABLE company_stamps (
  company_id    uuid PRIMARY KEY REFERENCES companies(id),
  content_type  text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg')),
  width         int NOT NULL CHECK (width BETWEEN 1 AND 600),
  height        int NOT NULL CHECK (height BETWEEN 1 AND 4000),
  size_bytes    int NOT NULL CHECK (size_bytes BETWEEN 1 AND 2097152),
  sha256        text NOT NULL,
  print_size    text NOT NULL DEFAULT 'medium' CHECK (print_size IN ('small', 'medium', 'large')),
  updated_by    uuid REFERENCES users(id),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE company_stamp_files (
  company_id    uuid PRIMARY KEY REFERENCES companies(id),
  data          bytea NOT NULL
);
ALTER TABLE company_document_settings ADD COLUMN print_stamp boolean NOT NULL DEFAULT false;

-- The bytes belong to a details row; the details row cannot be saved for another company.
CREATE FUNCTION before_stamp_file() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NOT EXISTS (SELECT 1 FROM company_stamps WHERE company_id = NEW.company_id) THEN RAISE EXCEPTION 'Save the stamp details first.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER company_stamp_files_check BEFORE INSERT OR UPDATE ON company_stamp_files FOR EACH ROW EXECUTE FUNCTION before_stamp_file();
CREATE TRIGGER company_stamps_check BEFORE INSERT OR UPDATE ON company_stamps FOR EACH ROW EXECUTE FUNCTION before_company_setting();
CREATE TRIGGER company_stamps_audit AFTER INSERT OR UPDATE OR DELETE ON company_stamps FOR EACH ROW EXECUTE FUNCTION audit_row();

-- A document type can print the stamp only while the company has one.
CREATE FUNCTION before_print_stamp() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.print_stamp AND NOT EXISTS (SELECT 1 FROM company_stamps WHERE company_id = NEW.company_id) THEN RAISE EXCEPTION 'Upload the stamp first.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER company_document_settings_stamp BEFORE INSERT OR UPDATE ON company_document_settings FOR EACH ROW EXECUTE FUNCTION before_print_stamp();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_stamps', 'company_stamp_files'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_is_company_admin(company_id))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_is_company_admin(company_id)) WITH CHECK (app_is_company_admin(company_id))', t || '_update', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR DELETE USING (app_is_company_admin(company_id))', t || '_delete', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO nusuh_app', t);
  END LOOP;
END $$;
