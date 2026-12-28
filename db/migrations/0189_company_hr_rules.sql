-- 0189 Company HR rules: the rates a company outside Saudi Arabia that runs payroll (today: Oman) enters itself. NEW TABLE ONLY.
-- Nothing that exists is altered. A Saudi company has no row and never can (a trigger refuses it): its payroll keeps the Saudi rules in the code
-- (GOSI, the labour-law overtime, sick-pay tiers and end of service), so for every existing company this migration changes nothing at all.
--   * company_hr_rules: one row per company, written by the company's Administrator only. The rules are one JSON document that the service
--     checks field by field (src/books/hrRules.ts): the day divisor, the overtime rule, the sick-pay tiers, the end of service scale, the
--     social protection rates and the default annual leave. Nothing is preset: until the Administrator saves them, payroll is not offered.

CREATE TABLE company_hr_rules (
  company_id uuid PRIMARY KEY REFERENCES companies(id),
  rules      jsonb NOT NULL CHECK (jsonb_typeof(rules) = 'object'),
  updated_by uuid DEFAULT app_user_id() REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION before_company_hr_rules_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT country FROM companies WHERE id = NEW.company_id) <> 'OM' THEN
    RAISE EXCEPTION 'Company HR rules are only for companies in Oman. A Saudi company uses the Saudi rules.';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER company_hr_rules_before_change BEFORE INSERT OR UPDATE ON company_hr_rules FOR EACH ROW EXECUTE FUNCTION before_company_hr_rules_change();
CREATE TRIGGER company_hr_rules_audit AFTER INSERT OR UPDATE OR DELETE ON company_hr_rules FOR EACH ROW EXECUTE FUNCTION audit_row();
ALTER TABLE company_hr_rules ENABLE ROW LEVEL SECURITY;
-- The books team reads them (payroll uses them); only the company's Administrator writes them.
CREATE POLICY company_hr_rules_read   ON company_hr_rules FOR SELECT USING (company_id = ANY (app_company_ids()) OR app_company_admin(company_id));
CREATE POLICY company_hr_rules_insert ON company_hr_rules FOR INSERT WITH CHECK (app_is_company_admin(company_id) OR app_company_admin(company_id));
CREATE POLICY company_hr_rules_update ON company_hr_rules FOR UPDATE USING (app_is_company_admin(company_id) OR app_company_admin(company_id))
  WITH CHECK (app_is_company_admin(company_id) OR app_company_admin(company_id));
GRANT SELECT, INSERT, UPDATE ON company_hr_rules TO nusuh_app;
