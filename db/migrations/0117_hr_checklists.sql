-- 0117 Employee onboarding and offboarding checklists (HRM).
-- One engine for both: a company keeps a standard list of tasks per kind (onboarding when someone joins, offboarding when someone leaves);
-- starting a checklist for an employee copies the active tasks with due dates counted from the start date; staff tick tasks off.
--   hr_checklist_templates: the standard tasks (never deleted; a task is archived instead). due_days counts from the start date (negative = before it).
--   hr_checklists: one per employee and kind.
--   hr_checklist_items: the employee's own copy of the tasks; ticking records who and when (set by the server, not by the caller).
-- Nothing here touches the ledger, payroll or ZATCA. Same access as the other HR data (the roles that post).
CREATE TABLE hr_checklist_templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  kind        text NOT NULL CHECK (kind IN ('onboarding', 'offboarding')),
  title       text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  title_ar    text CHECK (title_ar IS NULL OR length(title_ar) <= 120),
  due_days    integer NOT NULL DEFAULT 0 CHECK (due_days BETWEEN -365 AND 365),
  sort_order  integer NOT NULL DEFAULT 0,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_checklist_templates_company ON hr_checklist_templates (company_id, kind, status, sort_order);

CREATE TABLE hr_checklists (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES companies(id),
  employee_id uuid NOT NULL REFERENCES contacts(id),
  kind        text NOT NULL CHECK (kind IN ('onboarding', 'offboarding')),
  start_date  date NOT NULL,
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, kind)
);
CREATE INDEX hr_checklists_company ON hr_checklists (company_id, kind);

CREATE TABLE hr_checklist_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  checklist_id uuid NOT NULL REFERENCES hr_checklists(id),
  title        text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  title_ar     text CHECK (title_ar IS NULL OR length(title_ar) <= 120),
  due_date     date,
  sort_order   integer NOT NULL DEFAULT 0,
  done_at      timestamptz,
  done_by      uuid REFERENCES users(id),
  note         text CHECK (note IS NULL OR length(note) <= 300),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hr_checklist_items_list ON hr_checklist_items (checklist_id, sort_order);

-- Every row belongs to the company of the thing it points to; who ticked a task and when are set here, never taken from the caller.
CREATE FUNCTION before_hr_checklist() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.company_id <> OLD.company_id THEN RAISE EXCEPTION 'That belongs to a different company.'; END IF;
  IF TG_TABLE_NAME = 'hr_checklists' THEN
    IF NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = NEW.employee_id AND c.company_id = NEW.company_id AND c.is_employee) THEN
      RAISE EXCEPTION 'Choose an employee of this company.';
    END IF;
    IF TG_OP = 'UPDATE' AND (NEW.employee_id <> OLD.employee_id OR NEW.kind <> OLD.kind) THEN RAISE EXCEPTION 'A checklist stays with its employee.'; END IF;
    IF TG_OP = 'INSERT' AND app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id(); END IF;
  ELSIF TG_TABLE_NAME = 'hr_checklist_items' THEN
    IF NOT EXISTS (SELECT 1 FROM hr_checklists l WHERE l.id = NEW.checklist_id AND l.company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'That belongs to a different company.';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.checklist_id <> OLD.checklist_id THEN RAISE EXCEPTION 'A task stays on its checklist.'; END IF;
    IF NEW.done_at IS NULL THEN NEW.done_by := NULL;
    ELSIF TG_OP = 'INSERT' OR OLD.done_at IS NULL THEN NEW.done_at := now(); NEW.done_by := app_user_id();
    ELSE NEW.done_at := OLD.done_at; NEW.done_by := OLD.done_by; END IF;
  ELSIF TG_OP = 'INSERT' AND app_user_id() IS NOT NULL THEN NEW.created_by := app_user_id();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hr_checklist_templates_before BEFORE INSERT OR UPDATE ON hr_checklist_templates FOR EACH ROW EXECUTE FUNCTION before_hr_checklist();
CREATE TRIGGER hr_checklists_before BEFORE INSERT OR UPDATE ON hr_checklists FOR EACH ROW EXECUTE FUNCTION before_hr_checklist();
CREATE TRIGGER hr_checklist_items_before BEFORE INSERT OR UPDATE ON hr_checklist_items FOR EACH ROW EXECUTE FUNCTION before_hr_checklist();

CREATE TRIGGER hr_checklist_templates_audit AFTER INSERT OR UPDATE ON hr_checklist_templates FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER hr_checklists_audit AFTER INSERT OR UPDATE ON hr_checklists FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER hr_checklist_items_audit AFTER INSERT OR UPDATE ON hr_checklist_items FOR EACH ROW EXECUTE FUNCTION audit_row();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hr_checklist_templates', 'hr_checklists', 'hr_checklist_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT USING (company_id = ANY (app_company_ids()))', t || '_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_insert', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()))', t || '_update', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO nusuh_app', t);
  END LOOP;
END $$;
