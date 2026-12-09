-- 0140 Vacation approvals (Finance, then the Owner) and job titles that go when their module goes.
-- A vacation is requested by HR. Nothing is posted and nothing changes until two different people have approved it: first the person whose job title
-- is the finance step ("approved for posting"), then the person whose job title is the owner step ("approves the vacation"). Only then are the
-- annual leave approved and the vacation pay and air ticket posted. Neither can be the person who asked, and they cannot be the same person.
-- A job title that needs a module (Salesman needs CRM) has no access in a company where that module is off, while the module is off.

-- 1. The caller's job title as the application sees it: with its module off, no module access and no approving.
CREATE OR REPLACE FUNCTION app_client_role(p_company uuid)
RETURNS TABLE (permissions jsonb, can_approve boolean, name text, name_ar text, can_review boolean, can_sign_off boolean, pos_mode boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN p.paused THEN '{}'::jsonb ELSE r.permissions END, r.can_approve AND NOT p.paused, r.name, r.name_ar,
         r.can_review AND NOT p.paused, r.can_sign_off AND NOT p.paused, r.pos_mode AND NOT p.paused
  FROM memberships m JOIN client_roles r ON r.id = m.client_role_id
  CROSS JOIN LATERAL (SELECT r.requires_module IS NOT NULL AND NOT EXISTS (SELECT 1 FROM companies c WHERE c.id = p_company AND r.requires_module = ANY (c.modules)) AS paused) p
  WHERE m.user_id = app_user_id() AND m.company_id = p_company
$$;

-- 2. Which vacation step the caller's job title is (finance, owner or none).
CREATE FUNCTION app_vacation_step(p_company uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.limits ->> 'vacationApproval' FROM memberships m JOIN client_roles r ON r.id = m.client_role_id
  WHERE m.user_id = app_user_id() AND m.company_id = p_company AND r.status = 'active'
    AND (r.requires_module IS NULL OR EXISTS (SELECT 1 FROM companies c WHERE c.id = p_company AND r.requires_module = ANY (c.modules)))
$$;
GRANT EXECUTE ON FUNCTION app_vacation_step(uuid) TO nusuh_app;

-- 3. The standard Finance and Owner titles are the two steps (new firms and existing ones; a title that already says otherwise is left alone).
DO $$
DECLARE def text; fixed text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'add_default_client_roles';
  fixed := replace(def, '''{"Ownership":"edit"}''::jsonb, true, NULL, false, ''{}''::jsonb, NULL,', '''{"Ownership":"edit"}''::jsonb, true, NULL, false, ''{"vacationApproval":"owner"}''::jsonb, NULL,');
  fixed := replace(fixed, '"Manpower":"view"}''::jsonb, true, NULL, false, ''{}''::jsonb, NULL, 4)', '"Manpower":"view"}''::jsonb, true, NULL, false, ''{"vacationApproval":"finance"}''::jsonb, NULL, 4)');
  IF fixed = def OR position('"vacationApproval":"owner"' IN fixed) = 0 OR position('"vacationApproval":"finance"' IN fixed) = 0 THEN RAISE EXCEPTION 'add_default_client_roles was not changed'; END IF;
  EXECUTE fixed;
END $$;
UPDATE client_roles SET limits = limits || '{"vacationApproval":"finance"}'::jsonb WHERE name = 'Finance' AND default_for IS NULL AND NOT limits ? 'vacationApproval';
UPDATE client_roles SET limits = limits || '{"vacationApproval":"owner"}'::jsonb   WHERE name = 'Owner'   AND default_for IS NULL AND NOT limits ? 'vacationApproval';

-- 4. The requests.
CREATE TABLE vacation_requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL REFERENCES companies(id),
  contact_id   uuid NOT NULL REFERENCES contacts(id),
  start_date   date NOT NULL,
  end_date     date NOT NULL,
  days         integer NOT NULL CHECK (days > 0),
  ticket_cost  numeric(18,2) NOT NULL CHECK (ticket_cost >= 0),
  paid_from    uuid NOT NULL REFERENCES accounts(id),
  pay_date     date NOT NULL,
  note         text CHECK (note IS NULL OR length(note) <= 300),
  status       text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'finance_approved', 'approved', 'rejected', 'cancelled')),
  requested_by uuid NOT NULL REFERENCES users(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  finance_by   uuid REFERENCES users(id),
  finance_at   timestamptz,
  owner_by     uuid REFERENCES users(id),
  owner_at     timestamptz,
  rejected_by  uuid REFERENCES users(id),
  rejected_at  timestamptz,
  reason       text CHECK (reason IS NULL OR length(reason) <= 300),
  vacation_id  uuid REFERENCES employee_vacations(id),
  CHECK (end_date >= start_date AND days = end_date - start_date + 1),
  CHECK (status <> 'rejected' OR btrim(coalesce(reason, '')) <> ''),
  CHECK ((status = 'approved') = (vacation_id IS NOT NULL))
);
CREATE INDEX vacation_requests_company ON vacation_requests (company_id, status, requested_at);
CREATE INDEX vacation_requests_employee ON vacation_requests (company_id, contact_id, start_date);

CREATE FUNCTION before_vacation_request() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE step text := app_vacation_step(NEW.company_id); me uuid := app_user_id();
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'A vacation request is never deleted.'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT is_company_employee(NEW.company_id, NEW.contact_id) THEN RAISE EXCEPTION 'Choose an employee of this company.'; END IF;
    IF NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = NEW.paid_from AND a.company_id = NEW.company_id AND a.is_bank) THEN RAISE EXCEPTION 'Choose the bank or cash account the money is paid from.'; END IF;
    IF EXISTS (SELECT 1 FROM vacation_requests x WHERE x.contact_id = NEW.contact_id AND x.status IN ('requested', 'finance_approved') AND x.start_date <= NEW.end_date AND x.end_date >= NEW.start_date) THEN
      RAISE EXCEPTION 'This person already has a vacation waiting for approval on those days.';
    END IF;
    NEW.status := 'requested'; NEW.finance_by := NULL; NEW.finance_at := NULL; NEW.owner_by := NULL; NEW.owner_at := NULL; NEW.rejected_by := NULL; NEW.rejected_at := NULL;
    NEW.reason := NULL; NEW.vacation_id := NULL; NEW.requested_at := now();
    IF me IS NOT NULL THEN NEW.requested_by := me; END IF;
    RETURN NEW;
  END IF;
  -- an update: what was asked never changes, only its decision moves forward
  IF (NEW.company_id, NEW.contact_id, NEW.start_date, NEW.end_date, NEW.days, NEW.ticket_cost, NEW.paid_from, NEW.pay_date, NEW.requested_by, NEW.requested_at)
     IS DISTINCT FROM (OLD.company_id, OLD.contact_id, OLD.start_date, OLD.end_date, OLD.days, OLD.ticket_cost, OLD.paid_from, OLD.pay_date, OLD.requested_by, OLD.requested_at) THEN
    RAISE EXCEPTION 'A vacation request is not edited. Cancel it and ask again.';
  END IF;
  IF OLD.status IN ('approved', 'rejected', 'cancelled') THEN RAISE EXCEPTION 'This vacation request is closed.'; END IF;
  IF OLD.status = 'requested' AND NEW.status = 'finance_approved' THEN
    IF step IS DISTINCT FROM 'finance' THEN RAISE EXCEPTION 'Only the finance step approves a vacation for posting.'; END IF;
    IF me = OLD.requested_by THEN RAISE EXCEPTION 'You cannot approve your own request.'; END IF;
    NEW.finance_by := me; NEW.finance_at := now();
  ELSIF OLD.status = 'finance_approved' AND NEW.status = 'approved' THEN
    IF step IS DISTINCT FROM 'owner' THEN RAISE EXCEPTION 'Only the owner step approves the vacation.'; END IF;
    IF me = OLD.requested_by OR me = OLD.finance_by THEN RAISE EXCEPTION 'The owner approval is by a different person from the one who asked and the one who approved it for posting.'; END IF;
    NEW.owner_by := me; NEW.owner_at := now();
  ELSIF NEW.status = 'rejected' THEN
    IF NOT ((OLD.status = 'requested' AND step = 'finance') OR (OLD.status = 'finance_approved' AND step = 'owner')) THEN RAISE EXCEPTION 'You cannot reject this request at this step.'; END IF;
    NEW.rejected_by := me; NEW.rejected_at := now();
  ELSIF NEW.status = 'cancelled' THEN
    IF me IS DISTINCT FROM OLD.requested_by THEN RAISE EXCEPTION 'Only the person who asked can cancel a request.'; END IF;
  ELSE
    RAISE EXCEPTION 'A vacation request moves from requested to approved for posting to approved, or ends rejected or cancelled.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER vacation_requests_before BEFORE INSERT OR UPDATE OR DELETE ON vacation_requests FOR EACH ROW EXECUTE FUNCTION before_vacation_request();
CREATE TRIGGER vacation_requests_audit AFTER INSERT OR UPDATE ON vacation_requests FOR EACH ROW EXECUTE FUNCTION audit_row();

ALTER TABLE vacation_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY vacation_requests_read ON vacation_requests FOR SELECT USING (company_id = ANY (app_company_ids()));
CREATE POLICY vacation_requests_insert ON vacation_requests FOR INSERT WITH CHECK (app_has_role(company_id, posting_roles()));
CREATE POLICY vacation_requests_update ON vacation_requests FOR UPDATE USING (app_has_role(company_id, posting_roles())) WITH CHECK (app_has_role(company_id, posting_roles()));
GRANT SELECT, INSERT, UPDATE ON vacation_requests TO nusuh_app;
