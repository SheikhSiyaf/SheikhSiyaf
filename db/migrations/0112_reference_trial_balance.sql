-- 0112 Reference closing trial balance. The old system's trial balance at the day before go-live, kept beside the books so the Migration Report
-- can show, account by account, where Nusuh Books differs from it. Nothing is posted from it.
-- One row per account code; replaced as a whole while the migration is open; read by the company's people.
CREATE TABLE go_live_reference (
  company_id uuid NOT NULL REFERENCES companies(id),
  code       text NOT NULL CHECK (code ~ '^[1-9][0-9]{3}$'),
  debit      numeric(18,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit     numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  PRIMARY KEY (company_id, code)
);
ALTER TABLE go_live_reference ENABLE ROW LEVEL SECURITY;
CREATE POLICY go_live_reference_read ON go_live_reference FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE TRIGGER go_live_reference_audit AFTER INSERT OR UPDATE OR DELETE ON go_live_reference FOR EACH ROW EXECUTE FUNCTION audit_row();
GRANT SELECT ON go_live_reference TO nusuh_app;

CREATE FUNCTION go_live_set_reference(p_company uuid, p_rows jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r go_live;
BEGIN
  IF NOT app_has_role(p_company, posting_roles()) THEN RAISE EXCEPTION 'You cannot change the migration of this company.'; END IF;
  SELECT * INTO r FROM go_live WHERE company_id = p_company FOR UPDATE;
  IF r.company_id IS NULL OR r.status <> 'migrating' THEN RAISE EXCEPTION 'The migration is not open for changes.'; END IF;
  DELETE FROM go_live_reference WHERE company_id = p_company;
  INSERT INTO go_live_reference (company_id, code, debit, credit)
    SELECT p_company, x.code, x.debit, x.credit FROM jsonb_to_recordset(p_rows) AS x(code text, debit numeric, credit numeric);
END $$;
REVOKE ALL ON FUNCTION go_live_set_reference(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION go_live_set_reference(uuid, jsonb) TO nusuh_app;
