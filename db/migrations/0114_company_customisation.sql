-- 0114 Customising a company: defaults for new document lines, and which modules its menu shows.
--   company_document_settings: per document type, the account, cost centre and VAT code a new line starts with (all optional; a line can still be
--     changed by the person writing the document). The account and the cost centre must belong to the company.
--   company_menu: the modules the company's administrator has chosen to leave out of the menu. This tidies the menu only; it grants and removes no
--     access (job titles do that), and Home and Settings can never be hidden so the administrator cannot lock themselves out.

ALTER TABLE company_document_settings
  ADD COLUMN default_account_id uuid REFERENCES accounts(id),
  ADD COLUMN default_cost_centre_id uuid REFERENCES cost_centres(id),
  ADD COLUMN default_vat_code text CHECK (default_vat_code IN ('standard', 'zero', 'exempt', 'out_of_scope'));

CREATE FUNCTION before_doc_setting_defaults() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.default_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.default_account_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'That account belongs to a different company.';
  END IF;
  IF NEW.default_cost_centre_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cost_centres WHERE id = NEW.default_cost_centre_id AND company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'That cost centre belongs to a different company.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER company_document_settings_defaults BEFORE INSERT OR UPDATE ON company_document_settings FOR EACH ROW EXECUTE FUNCTION before_doc_setting_defaults();

CREATE TABLE company_menu (
  company_id      uuid PRIMARY KEY REFERENCES companies(id),
  hidden_modules  text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(hidden_modules) <= 40 AND NOT (hidden_modules && ARRAY['Home', 'Settings'])),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER company_menu_audit AFTER INSERT OR UPDATE OR DELETE ON company_menu FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE company_menu ENABLE ROW LEVEL SECURITY;
CREATE POLICY company_menu_read ON company_menu FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY company_menu_insert ON company_menu FOR INSERT WITH CHECK (app_is_company_admin(company_id));
CREATE POLICY company_menu_update ON company_menu FOR UPDATE USING (app_is_company_admin(company_id)) WITH CHECK (app_is_company_admin(company_id));
GRANT SELECT, INSERT, UPDATE ON company_menu TO nusuh_app;
