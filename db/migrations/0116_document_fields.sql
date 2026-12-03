-- 0116 Extra fields on documents. A company defines up to five fields of its own (for example "PO number", "Project", "Contract") for the documents
-- it wants them on; the person writing a draft fills them in; they print in the details block at the top of the PDF in English and Arabic.
-- They are printed only: the ZATCA XML, its QR code and every amount are built from the document itself and never read these.
--   company_document_fields: the fields (never deleted, because documents refer to them; a field is archived instead). Only the administrator writes.
--   documents.custom_values: {field id: text up to 200 characters}. Changes only while the document is a draft; a posted document is never changed.
CREATE TABLE company_document_fields (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  label       text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 60),
  label_ar    text CHECK (label_ar IS NULL OR length(label_ar) <= 60),
  doc_types   text[] NOT NULL CHECK (cardinality(doc_types) >= 1 AND doc_types <@ ARRAY['invoice', 'quotation', 'credit_note', 'debit_note', 'purchase_order']),
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX company_document_fields_company ON company_document_fields (company_id, status);

CREATE FUNCTION before_document_field() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  IF NEW.status = 'active' AND (SELECT count(*) FROM company_document_fields WHERE company_id = NEW.company_id AND status = 'active' AND id <> NEW.id) >= 5 THEN
    RAISE EXCEPTION 'A company can have up to 5 extra fields on its documents. Archive one first.';
  END IF;
  IF TG_OP = 'INSERT' AND app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER company_document_fields_before BEFORE INSERT OR UPDATE ON company_document_fields FOR EACH ROW EXECUTE FUNCTION before_document_field();
CREATE FUNCTION forbid_field_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'A document field is never deleted. Archive it instead.'; END $$;
CREATE TRIGGER company_document_fields_nodelete BEFORE DELETE ON company_document_fields FOR EACH ROW EXECUTE FUNCTION forbid_field_delete();
CREATE TRIGGER company_document_fields_audit AFTER INSERT OR UPDATE OR DELETE ON company_document_fields FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE company_document_fields ENABLE ROW LEVEL SECURITY;
CREATE POLICY company_document_fields_read ON company_document_fields FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY company_document_fields_insert ON company_document_fields FOR INSERT WITH CHECK (app_is_company_admin(company_id));
CREATE POLICY company_document_fields_update ON company_document_fields FOR UPDATE USING (app_is_company_admin(company_id)) WITH CHECK (app_is_company_admin(company_id));
GRANT SELECT, INSERT, UPDATE ON company_document_fields TO nusuh_app;

ALTER TABLE documents ADD COLUMN custom_values jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(custom_values) = 'object');

CREATE FUNCTION before_document_custom_values() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE k text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.custom_values IS NOT DISTINCT FROM OLD.custom_values THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status <> 'draft' THEN RAISE EXCEPTION 'A posted document is never changed.'; END IF;
  FOR k IN SELECT jsonb_object_keys(NEW.custom_values) LOOP
    IF k !~ '^[0-9a-f-]{36}$' OR NOT EXISTS (SELECT 1 FROM company_document_fields f WHERE f.id = k::uuid AND f.company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'That field belongs to a different company.';
    END IF;
    IF jsonb_typeof(NEW.custom_values -> k) <> 'string' OR length(NEW.custom_values ->> k) > 200 THEN RAISE EXCEPTION 'A document field holds text up to 200 characters.'; END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER documents_custom_values BEFORE INSERT OR UPDATE OF custom_values ON documents FOR EACH ROW EXECUTE FUNCTION before_document_custom_values();
