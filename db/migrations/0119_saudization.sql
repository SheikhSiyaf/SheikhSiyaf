-- 0119 Saudization (Nitaqat) target, entered by hand (HRM).
-- One row per company: the required Saudi share the company reads from its own Qiwa / Nitaqat certificate, with the band name, the
-- certificate date and a note. Nothing here is a Ministry table: the company types its own figure. The counts (Saudi, total, extra or
-- short) are worked out when the page is opened from the employees' nationality, so nothing here can drift. Nothing posts to the ledger.
CREATE TABLE company_saudization (
  company_id       uuid PRIMARY KEY REFERENCES companies(id),
  required_percent numeric(5,2) NOT NULL CHECK (required_percent BETWEEN 0 AND 100),
  band_label       text CHECK (band_label IS NULL OR length(btrim(band_label)) BETWEEN 1 AND 60),
  certificate_date date,
  note             text CHECK (note IS NULL OR length(note) <= 300),
  updated_by       uuid REFERENCES users(id),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- Who changed it and when are set here, never taken from the caller; the company never moves.
CREATE FUNCTION before_company_saudization() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  NEW.updated_by := app_user_id();
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER company_saudization_before BEFORE INSERT OR UPDATE ON company_saudization FOR EACH ROW EXECUTE FUNCTION before_company_saudization();
CREATE TRIGGER company_saudization_audit AFTER INSERT OR UPDATE ON company_saudization FOR EACH ROW EXECUTE FUNCTION audit_row();

ALTER TABLE company_saudization ENABLE ROW LEVEL SECURITY;
CREATE POLICY company_saudization_read ON company_saudization FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY company_saudization_insert ON company_saudization FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY company_saudization_update ON company_saudization FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE ON company_saudization TO nusuh_app;
